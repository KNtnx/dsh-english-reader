/**
 * Audio imports: receive a recording, keep it, transcribe it, hand back words.
 *
 * One import is a small state machine the panel drives with a few requests:
 *
 *   receiving → transcribing → done
 *                ↘ error
 *
 * The panel cannot decode audio on the host (no `AudioContext` there and no
 * ffmpeg to depend on), so it decodes in the browser and sends two streams:
 *
 * - `original` — the file as the user picked it, kept under `audio/` so the
 *   reader can play the real recording;
 * - `pcm` — 16 kHz mono `Int16`, transient, deleted once the transcript exists.
 *
 * Recognition itself happens in `asr-worker.mjs`: a separate process, because an
 * ONNX session blocks the event loop and the reader must keep speaking while a
 * long file is transcribed.
 */

import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { appendFile, mkdir, readdir, rename, rm, stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ASR_MODEL_DTYPE, ASR_MODEL_ID, AUDIO_EXTS, MAX_AUDIO_BYTES, MAX_AUDIO_CHUNK, MAX_AUDIO_MS,
  audioDir, importDir, modelDir,
} from './constants.js';

/** Sample rate the panel decodes to; Whisper is trained on exactly this. */
const SAMPLE_RATE = 16000;

/** How long one recording may take to recognize before the host gives up. */
const JOB_TIMEOUT_MS = 20 * 60 * 1000;

/** A worker that has been idle this long is dropped; the model costs ~300 MB. */
const IDLE_EXIT_MS = 60 * 1000;

/** A finished job nobody collected is forgotten, not kept forever. */
const JOB_TTL_MS = 30 * 60 * 1000;

/** An import larger than this in PCM terms cannot fit the duration limit. */
const MAX_PCM_BYTES = (MAX_AUDIO_MS / 1000) * SAMPLE_RATE * 4;

/** @type {Map<string, any>} imports by id, in every state. */
const jobs = new Map();

/** The recognition worker while it is running. */
let worker = null;
/** @type {Map<number, {resolve: Function, reject: Function, timer: any}>} replies awaited by id. */
const waiting = new Map();
/** Buffered stdout lines. */
let stdoutBuffer = '';
/** The worker's last stderr, for a failure message a user can act on. */
let workerStderr = '';
/** Request ids are the worker's business; the host only needs them unique. */
let nextRequest = 1;
/** Set while a recognition request is in flight. */
let busy = false;
/** Drops an idle worker. */
let idleTimer = null;

/** A failure with a code the panel can explain, instead of a bare 500. */
export class ImportError extends Error {
  /** @param {string} code - `unsupported`, `too-large`, `too-long`, `no-import`, `bad-chunk`, `engine-missing`, `audio`, `model`. @param {string} message - what happened. */
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

/** @param {unknown} error - anything thrown. @returns {string} its message. */
function messageOf(error) {
  return error instanceof Error ? error.message : String(error);
}

/**
 * The extension a file keeps on disk.
 *
 * The user's own extension wins when the browser named one, so a `.m4a` stays a
 * `.m4a`; the MIME type is the fallback for a file the picker gave without one.
 * @param {string} name - the original file name.
 * @param {string} type - the MIME type the browser reported.
 * @returns {string} an extension from `AUDIO_EXTS`, or an empty string.
 */
export function extensionOf(name, type) {
  const fromName = String(name).toLowerCase().match(/\.([a-z0-9]{2,5})$/)?.[1] ?? '';
  if (AUDIO_EXTS.includes(fromName)) return fromName;
  const byType = {
    'audio/mpeg': 'mp3', 'audio/mp3': 'mp3',
    'audio/mp4': 'm4a', 'audio/x-m4a': 'm4a', 'audio/aac': 'aac',
    'audio/wav': 'wav', 'audio/x-wav': 'wav', 'audio/wave': 'wav',
    'audio/ogg': 'ogg', 'audio/opus': 'opus',
    'audio/flac': 'flac', 'audio/x-flac': 'flac',
    'audio/webm': 'webm',
  };
  return byType[String(type).toLowerCase()] ?? '';
}

/**
 * Begin one import. Nothing is written until a chunk arrives, so a cancelled
 * picker leaves no directory behind.
 * @param {{name?: string, type?: string, bytes?: number, durationMs?: number}} draft - what the panel picked.
 * @returns {Promise<{id: string, sampleRate: number}>} the import to upload against.
 */
export async function startImport(draft) {
  const bytes = Number(draft?.bytes ?? 0);
  const durationMs = Number(draft?.durationMs ?? 0);
  const ext = extensionOf(String(draft?.name ?? ''), String(draft?.type ?? ''));
  if (ext === '') throw new ImportError('unsupported', 'that file is not an audio format this panel can read');
  if (!Number.isFinite(bytes) || bytes <= 0) throw new ImportError('unsupported', 'the file is empty');
  if (bytes > MAX_AUDIO_BYTES) throw new ImportError('too-large', `the file is larger than ${Math.round(MAX_AUDIO_BYTES / 1024 / 1024)} MB`);
  if (!Number.isFinite(durationMs) || durationMs <= 0) throw new ImportError('audio', 'the file holds no readable audio');
  if (durationMs > MAX_AUDIO_MS) throw new ImportError('too-long', `recordings longer than ${Math.round(MAX_AUDIO_MS / 60000)} minutes are not supported yet`);
  const id = randomBytes(9).toString('hex');
  const job = {
    id,
    state: 'receiving',
    name: String(draft?.name ?? '').slice(0, 200),
    ext,
    bytes,
    durationMs: Math.round(durationMs),
    received: { original: 0, pcm: 0 },
    nextSeq: { original: 0, pcm: 0 },
    error: '',
    code: '',
    text: '',
    words: [],
    pauses: [],
    samples: 0,
    updatedAt: Date.now(),
  };
  jobs.set(id, job);
  await mkdir(join(importDir(), id), { recursive: true });
  sweep();
  return { id, sampleRate: SAMPLE_RATE };
}

/** @param {string} id - an import id. @returns {any} the job; throws when unknown. */
function jobOf(id) {
  const job = jobs.get(String(id ?? ''));
  if (job === undefined) throw new ImportError('no-import', 'this import is no longer on the host');
  return job;
}

/**
 * Append one chunk of a stream.
 *
 * `seq` is checked rather than trusted: chunks carry the order the browser read
 * them in, and a gap would silently corrupt the recording.
 * @param {string} id - the import.
 * @param {'original'|'pcm'} kind - which stream.
 * @param {number} seq - the chunk's position, from zero.
 * @param {Buffer} body - the chunk itself.
 * @returns {Promise<{received: number, samples: number}>} how much has arrived.
 */
export async function appendChunk(id, kind, seq, body) {
  const job = jobOf(id);
  if (job.state !== 'receiving') throw new ImportError('bad-chunk', 'this import is not accepting audio any more');
  if (kind !== 'original' && kind !== 'pcm') throw new ImportError('bad-chunk', 'unknown stream');
  if (!Number.isInteger(seq) || seq !== job.nextSeq[kind]) throw new ImportError('bad-chunk', `expected chunk ${job.nextSeq[kind]}`);
  if (!Buffer.isBuffer(body) || body.length === 0) throw new ImportError('bad-chunk', 'the chunk is empty');
  if (body.length > MAX_AUDIO_CHUNK) throw new ImportError('too-large', 'the chunk is larger than the host accepts');
  if (kind === 'original') {
    if (job.received.original + body.length > job.bytes) throw new ImportError('too-large', 'the upload is larger than the file it declared');
    await appendFile(join(importDir(), job.id, `original.${job.ext}`), body);
    job.received.original += body.length;
  } else {
    if (job.received.pcm + body.length > MAX_PCM_BYTES) throw new ImportError('too-long', 'the recording is longer than this host will transcribe');
    if (body.length % 2 !== 0) throw new ImportError('bad-chunk', 'PCM chunks must be whole 16-bit samples');
    // Int16 on the wire (half the bytes), Float32 on disk (what Whisper wants).
    const samples = new Float32Array(body.length / 2);
    for (let index = 0; index < samples.length; index += 1) samples[index] = body.readInt16LE(index * 2) / 32768;
    await appendFile(join(importDir(), job.id, 'pcm.f32'), Buffer.from(samples.buffer));
    job.received.pcm += body.length;
    job.samples += samples.length;
  }
  job.nextSeq[kind] += 1;
  job.updatedAt = Date.now();
  return { received: job.received[kind], samples: job.samples };
}

/** The shape the panel is allowed to see; never a path. */
function publicJob(job) {
  return {
    id: job.id,
    state: job.state,
    name: job.name,
    durationMs: job.durationMs,
    received: job.received,
    bytes: job.bytes,
    samples: job.samples,
    error: job.error,
    code: job.code,
    ...(job.state === 'done'
      ? {
        text: job.text,
        words: job.words,
        pauses: job.pauses,
        audio: { file: `${job.id}.${job.ext}`, name: job.name, bytes: job.received.original, durationMs: job.durationMs },
      }
      : {}),
  };
}

/**
 * Stop receiving, keep the recording, and start recognizing.
 *
 * Recognition runs in the background: the panel polls the status route, so a
 * twenty-minute file does not hold an HTTP request open for twenty minutes.
 * @param {string} id - the import.
 * @param {(job: any) => Promise<{text: string, words: any[], pauses?: number[]}>} [run] - the recogniser, injectable for tests.
 * @returns {Promise<{state: string}>} the state right after the call.
 */
export async function finishImport(id, run = recognize) {
  const job = jobOf(id);
  if (job.state !== 'receiving') throw new ImportError('bad-chunk', 'this import has already been finished');
  if (job.received.original === 0) throw new ImportError('audio', 'no audio was uploaded');
  if (job.samples === 0) throw new ImportError('audio', 'the recording holds no samples');
  await mkdir(audioDir(), { recursive: true });
  await rename(join(importDir(), job.id, `original.${job.ext}`), join(audioDir(), `${job.id}.${job.ext}`));
  job.state = 'transcribing';
  job.updatedAt = Date.now();
  void transcribe(job, run);
  return { state: job.state };
}

/**
 * Run the recogniser and fold the answer into the job.
 * @param {any} job - the import being transcribed.
 * @param {(job: any) => Promise<{text: string, words: any[], pauses?: number[]}>} run - the recogniser.
 */
async function transcribe(job, run) {
  let failure = null;
  try {
    const result = await run(job);
    job.text = String(result?.text ?? '').trim();
    job.words = Array.isArray(result?.words) ? result.words : [];
    job.pauses = Array.isArray(result?.pauses) ? result.pauses : [];
    if (job.text === '') throw new ImportError('audio', 'no English speech was found in this recording');
  } catch (error) {
    failure = error;
  }
  // The PCM exists only for the recogniser; the recording itself stays. The
  // cleanup runs before the state changes, so "done" also means "tidy".
  await rm(join(importDir(), job.id), { recursive: true, force: true }).catch(() => {});
  if (failure === null) {
    job.state = 'done';
  } else {
    job.state = 'error';
    job.code = failure instanceof ImportError ? failure.code : 'model';
    job.error = messageOf(failure);
  }
  job.updatedAt = Date.now();
}

/** @param {string} id - the import. @returns {any} its public shape. */
export function importStatus(id) {
  const job = jobOf(id);
  return publicJob(job);
}

/**
 * Forget one import, cancelling recognition when it is running.
 * @param {string} id - the import.
 */
export function cancelImport(id) {
  const job = jobs.get(String(id ?? ''));
  if (job === undefined) return;
  if (job.state === 'transcribing' && busy) stopWorker('cancelled');
  jobs.delete(job.id);
  void rm(join(importDir(), job.id), { recursive: true, force: true }).catch(() => {});
}

/** Forget finished imports nobody came back for. */
function sweep() {
  const cutoff = Date.now() - JOB_TTL_MS;
  for (const [id, job] of jobs) {
    if (job.state === 'receiving' || job.state === 'transcribing') continue;
    if (job.updatedAt > cutoff) continue;
    jobs.delete(id);
  }
}

/** Start the recognition worker if it is not running. */
function startWorker() {
  if (worker !== null) return worker;
  const script = fileURLToPath(new URL('../asr-worker.mjs', import.meta.url));
  const child = spawn(process.execPath, [script], {
    cwd: dirname(script),
    env: {
      ...process.env,
      ER_MODEL_DIR: modelDir(),
      ER_ASR_MODEL: ASR_MODEL_ID,
      ER_ASR_DTYPE: ASR_MODEL_DTYPE,
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  workerStderr = '';
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    stdoutBuffer += chunk;
    let index;
    while ((index = stdoutBuffer.indexOf('\n')) >= 0) {
      const line = stdoutBuffer.slice(0, index).trim();
      stdoutBuffer = stdoutBuffer.slice(index + 1);
      if (line === '') continue;
      let message;
      try { message = JSON.parse(line); } catch { continue; }
      if (message.event !== undefined) continue;
      const entry = waiting.get(message.id);
      if (entry === undefined) continue;
      waiting.delete(message.id);
      clearTimeout(entry.timer);
      busy = false;
      if (message.ok === true) entry.resolve(message);
      else entry.reject(new ImportError(message.code === 'engine-missing' ? 'engine-missing' : message.code ?? 'model', String(message.error ?? 'recognition failed')));
    }
  });
  child.stderr.on('data', (chunk) => {
    workerStderr = (workerStderr + chunk).slice(-4000);
  });
  child.on('exit', (code) => {
    worker = null;
    busy = false;
    const why = workerStderr === '' ? '' : `: ${workerStderr.slice(-300)}`;
    for (const [id, entry] of waiting) {
      clearTimeout(entry.timer);
      entry.reject(new ImportError('model', `recognition worker stopped (code ${String(code)})${why}`));
      waiting.delete(id);
    }
  });
  child.on('error', (error) => {
    worker = null;
    for (const [id, entry] of waiting) {
      clearTimeout(entry.timer);
      entry.reject(new ImportError('model', messageOf(error)));
      waiting.delete(id);
    }
  });
  worker = child;
  return child;
}

/** Stop the worker; a later import starts a fresh one. */
export function stopWorker(reason = 'idle') {
  if (idleTimer !== null) {
    clearTimeout(idleTimer);
    idleTimer = null;
  }
  if (worker === null) return;
  const child = worker;
  worker = null;
  busy = false;
  for (const [id, entry] of waiting) {
    clearTimeout(entry.timer);
    entry.reject(new ImportError('model', `recognition stopped (${reason})`));
    waiting.delete(id);
  }
  try { child.stdin?.end(); } catch { /* already gone */ }
  try { child.kill('SIGTERM'); } catch { /* already gone */ }
}

/**
 * Ask the worker to transcribe one job's PCM.
 * @param {any} job - the import to recognise.
 * @returns {Promise<{text: string, words: any[], pauses?: number[]}>} the transcript.
 */
async function recognize(job) {
  if (busy) throw new ImportError('model', 'another recording is still being transcribed');
  const child = startWorker();
  if (idleTimer !== null) {
    clearTimeout(idleTimer);
    idleTimer = null;
  }
  busy = true;
  const id = (nextRequest += 1);
  const reply = new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      waiting.delete(id);
      busy = false;
      stopWorker('timeout');
      reject(new ImportError('model', 'recognition took too long and was stopped'));
    }, JOB_TIMEOUT_MS);
    waiting.set(id, { resolve, reject, timer });
  });
  const line = `${JSON.stringify({
    id,
    op: 'transcribe',
    pcm: join(importDir(), job.id, 'pcm.f32'),
    sampleRate: SAMPLE_RATE,
  })}\n`;
  await new Promise((resolve, reject) => {
    child.stdin.write(line, (error) => (error === null || error === undefined ? resolve() : reject(new ImportError('model', messageOf(error)))));
  });
  const answer = await reply;
  // One worker, one job: keep the model warm for a moment, then let it go.
  idleTimer = setTimeout(() => stopWorker('idle'), IDLE_EXIT_MS);
  idleTimer.unref?.();
  return {
    text: String(answer.text ?? ''),
    words: Array.isArray(answer.words) ? answer.words : [],
    pauses: Array.isArray(answer.pauses) ? answer.pauses : [],
  };
}

/**
 * Whether a stored file may be played back.
 * @param {string} file - the name the panel stored on the dialogue.
 * @returns {Promise<{path: string, bytes: number, type: string}|null>} the file, or null when it is gone.
 */
export async function audioFile(file) {
  const name = String(file ?? '');
  // `<import id>.<ext>`: anything else is not a file this host wrote.
  if (!/^[a-f0-9]{8,40}\.(mp3|m4a|aac|wav|ogg|oga|opus|flac|webm)$/.test(name)) return null;
  const path = join(audioDir(), name);
  try {
    const info = await stat(path);
    if (!info.isFile()) return null;
    return { path, bytes: info.size, type: mediaTypeOf(name) };
  } catch {
    return null;
  }
}

/**
 * The content type a browser needs to play a stored recording.
 * @param {string} name - the stored file name.
 * @returns {string} its MIME type.
 */
export function mediaTypeOf(name) {
  const ext = String(name).split('.').pop();
  const known = {
    mp3: 'audio/mpeg', m4a: 'audio/mp4', aac: 'audio/aac', wav: 'audio/wav',
    ogg: 'audio/ogg', oga: 'audio/ogg', opus: 'audio/ogg', flac: 'audio/flac', webm: 'audio/webm',
  };
  return known[ext] ?? 'application/octet-stream';
}

/** Delete every stored recording (used by uninstall; the library is kept). */
export async function removeAudio() {
  await rm(audioDir(), { recursive: true, force: true }).catch(() => {});
  await rm(importDir(), { recursive: true, force: true }).catch(() => {});
}

/** The names of the stored recordings, for tests and the uninstaller. */
export async function listAudio() {
  try {
    return await readdir(audioDir());
  } catch {
    return [];
  }
}