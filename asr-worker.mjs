/**
 * Recognition worker: one child process that turns 16 kHz mono PCM into English
 * text with word times.
 *
 * The plugin host cannot load the engine itself — its module loader evaluates a
 * CommonJS package to an empty `exports` — so Whisper lives here, next to the
 * speech worker and with a normal module system of its own.
 *
 * Requests (host → worker), one JSON object per line:
 *   {"id":1,"op":"transcribe","pcm":"/abs/path.pcm","sampleRate":16000}
 *   {"id":2,"op":"warm"}
 *
 * Replies (worker → host):
 *   {"id":1,"ok":true,"text":"…","words":[{"text":"Hello","start":120,"end":480}],"durationMs":24000}
 *   {"id":1,"ok":false,"code":"engine-missing"|"audio"|"model","error":"…"}
 *
 * Events (worker → host, not tied to a request):
 *   {"event":"progress","phase":"download","loaded":1,"total":2,"file":"…"}
 *   {"event":"phase","phase":"ready"|"transcribing"}
 *
 * Times are milliseconds from the start of the recording. A word whose start
 * the model could not place is left out: the panel aligns what it gets and
 * spreads a sentence over the gap.
 */

import { readFile } from 'node:fs/promises'

const MODEL_ID = process.env.ER_ASR_MODEL ?? 'onnx-community/whisper-base.en'
const MODEL_DTYPE = process.env.ER_ASR_DTYPE ?? 'q8'
const MODEL_DIR = process.env.ER_MODEL_DIR ?? ''

/** The module is imported once; the session is built once and kept. */
let pipelinePromise = null

/** @param {object} payload - one JSON object per line. */
function emit(payload) {
  process.stdout.write(`${JSON.stringify(payload)}\n`)
}

/** The code both the event and the reply carry when the optional engine is absent. */
const ENGINE_MISSING = 'engine-missing'

/** @param {unknown} error - anything thrown. @returns {string} its message. */
function messageOf(error) {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Whether a failure to load the engine means the optional packages are absent.
 *
 * `@huggingface/transformers` and its ONNX runtime arrive with the local speech
 * engine; a profile that never installed it has no recogniser either, and that
 * is the normal state of a fresh install rather than a broken model.
 * @param {unknown} error - the load failure.
 * @returns {boolean} whether the engine was never installed.
 */
function isEngineMissing(error) {
  const code = String(error?.code ?? '')
  if (code === 'ERR_MODULE_NOT_FOUND' || code === 'MODULE_NOT_FOUND') return true
  return /cannot find (module|package)|libonnxruntime|onnxruntime_binding|cannot open shared object|NODE_MODULE_VERSION/i.test(messageOf(error))
}

/** An error the host can classify instead of reporting as a generic failure. */
class Coded extends Error {
  /** @param {string} code - `audio`, `model`, or `engine-missing`. @param {string} message - what went wrong. */
  constructor(code, message) {
    super(message)
    this.code = code
  }
}

/** Load Whisper once; every later request reuses the session. */
async function recognizer() {
  if (pipelinePromise !== null) return pipelinePromise
  pipelinePromise = (async () => {
    const { pipeline, env } = await import('@huggingface/transformers')
    // The model lands in the same cache the speech model uses, so one directory
    // holds everything the plugin ever downloaded.
    env.allowLocalModels = true
    env.allowRemoteModels = true
    env.useBrowserCache = false
    if (MODEL_DIR !== '') env.cacheDir = MODEL_DIR
    return pipeline('automatic-speech-recognition', MODEL_ID, {
      dtype: MODEL_DTYPE,
      progress_callback: (event) => {
        if (event?.status === 'progress' && typeof event.loaded === 'number') {
          emit({ event: 'progress', phase: 'download', loaded: event.loaded, total: Number(event.total ?? 0), file: String(event.file ?? '') })
        }
        if (event?.status === 'ready') emit({ event: 'phase', phase: 'ready' })
      },
    })
  })().catch((error) => {
    // A failed import must be retryable: the user may install the engine and
    // press again without restarting the plugin.
    pipelinePromise = null
    throw error
  })
  return pipelinePromise
}

/**
 * Read one PCM file as float samples.
 *
 * The panel sends 16 kHz mono Int16 and the host converts on the way in, so the
 * file is already `Float32` little-endian here.
 * @param {string} path - the file to read.
 * @returns {Promise<Float32Array>} the samples.
 */
async function readPcm(path) {
  const buffer = await readFile(path)
  if (buffer.length < 4) throw new Coded('audio', 'the recording holds no audio')
  if (buffer.length % 4 !== 0) throw new Coded('audio', 'the recording is truncated')
  // `Buffer` views do not promise 4-byte alignment, so copy into a fresh array.
  const samples = new Float32Array(buffer.length / 4)
  Buffer.from(samples.buffer).set(buffer)
  return samples
}

/**
 * Turn one recognition result into the word list the panel aligns against.
 *
 * Whisper reports one chunk per word when asked for word timestamps, and one
 * chunk per segment otherwise. Both carry `{text, timestamp:[start,end]}`; a
 * missing start is left out rather than guessed.
 * @param {any} output - the pipeline result.
 * @returns {Array<{text: string, start: number, end: number}>} words in order.
 */
function wordsOf(output) {
  const chunks = Array.isArray(output?.chunks) ? output.chunks : []
  const words = []
  for (const chunk of chunks) {
    const text = String(chunk?.text ?? '').trim()
    if (text === '') continue
    const span = Array.isArray(chunk?.timestamp) ? chunk.timestamp : []
    const start = Number(span[0])
    const end = Number(span[1])
    if (!Number.isFinite(start)) continue
    words.push({ text, start: Math.round(start * 1000), end: Math.round((Number.isFinite(end) ? end : start) * 1000) })
  }
  return words
}

/**
 * Transcribe one request.
 * @param {{pcm: string, sampleRate?: number}} request - where the audio is.
 * @returns {Promise<{text: string, words: any[], durationMs: number}>} the transcript.
 */
async function transcribe(request) {
  const path = String(request?.pcm ?? '')
  if (path === '') throw new Coded('audio', 'no recording was named')
  const sampleRate = Number(request?.sampleRate ?? 16000)
  const samples = await readPcm(path)
  const model = await recognizer()
  emit({ event: 'phase', phase: 'transcribing' })
  // 30 s windows with 5 s of overlap: Whisper's own segmentation, which is what
  // keeps a sentence from being cut at a window edge.
  const output = await model(samples, {
    chunk_length_s: 30,
    stride_length_s: 5,
    return_timestamps: 'word',
    language: 'en',
    task: 'transcribe',
  })
  const text = String(output?.text ?? '').trim()
  if (text === '') throw new Coded('audio', 'no English speech was found in this recording')
  return { text, words: wordsOf(output), durationMs: Math.round((samples.length / sampleRate) * 1000) }
}

/** @param {any} request - one decoded request line. */
async function run(request) {
  if (request?.op === 'warm') {
    await recognizer()
    emit({ id: request.id, ok: true, warm: true })
    return
  }
  if (request?.op !== 'transcribe') {
    emit({ id: request.id, ok: false, code: 'model', error: `unknown op ${String(request?.op)}` })
    return
  }
  try {
    const result = await transcribe(request)
    emit({ id: request.id, ok: true, ...result })
  } catch (error) {
    const code = error instanceof Coded ? error.code : isEngineMissing(error) ? ENGINE_MISSING : 'model'
    emit({ id: request.id, ok: false, code, error: messageOf(error) })
  }
}

/** One worker handles one request at a time: the host serialises the jobs. */
let queue = Promise.resolve()

let buffer = ''
process.stdin.setEncoding('utf8')
process.stdin.on('data', (chunk) => {
  buffer += chunk
  let index
  while ((index = buffer.indexOf('\n')) >= 0) {
    const line = buffer.slice(0, index).trim()
    buffer = buffer.slice(index + 1)
    if (line === '') continue
    let request
    try {
      request = JSON.parse(line)
    } catch {
      continue
    }
    queue = queue.then(() => run(request))
  }
})

process.stdin.on('end', () => {
  queue.finally(() => process.exit(0))
})