/**
 * Audio imports: the three streams a recording travels through, and what the
 * host does when one of them arrives wrong.
 *
 * Recognition itself is not exercised here — the runner is injected, the same
 * way the engine installer is, so the state machine is tested without a model,
 * a download, or twenty minutes of CPU.
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, readdir, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

process.env.DSH_HOME = await mkdtemp(join(tmpdir(), 'er-asr-test-'))
const asr = await import('../host/asr.js')
const constants = await import('../host/constants.js')
const routes = await import('../host/routes.js')

/** A tiny "recording": 100 ms of a quiet tone as Int16, and a fake container. */
function pcmOf(samples = 1600) {
  const buffer = Buffer.alloc(samples * 2)
  for (let index = 0; index < samples; index += 1) buffer.writeInt16LE(Math.round(1200 * Math.sin(index / 8)), index * 2)
  return buffer
}

const FAKE_WORDS = [
  { text: 'They', start: 0, end: 260 },
  { text: 'revive', start: 260, end: 620 },
  { text: 'it.', start: 620, end: 900 },
]

/** Open one import and push both streams through, as the panel does. */
async function receive(overrides = {}) {
  const started = await asr.startImport({
    name: 'talk.mp3',
    type: 'audio/mpeg',
    bytes: 8,
    durationMs: 100,
    ...overrides,
  })
  const original = Buffer.from('ID3fake!')
  await asr.appendChunk(started.id, 'original', 0, original)
  await asr.appendChunk(started.id, 'pcm', 0, pcmOf())
  return { ...started, original }
}

test('an import is named after the container it really is', () => {
  assert.equal(asr.extensionOf('talk.mp3', 'audio/mpeg'), 'mp3')
  assert.equal(asr.extensionOf('Talk.M4A', 'audio/mp4'), 'm4a')
  assert.equal(asr.extensionOf('voice', 'audio/x-wav'), 'wav', 'the browser type is the fallback')
  assert.equal(asr.extensionOf('notes.txt', 'text/plain'), '', 'a text file is not audio')
  assert.equal(asr.mediaTypeOf('x.mp3'), 'audio/mpeg')
  assert.equal(asr.mediaTypeOf('x.m4a'), 'audio/mp4', 'an m4a has to be served as mp4 to play')
})

test('an import the host cannot take is refused with a code the panel can explain', async () => {
  await assert.rejects(asr.startImport({ name: 'a.txt', type: 'text/plain', bytes: 10, durationMs: 1000 }),
    (error) => error.code === 'unsupported')
  await assert.rejects(asr.startImport({ name: 'a.mp3', type: 'audio/mpeg', bytes: 10, durationMs: 0 }),
    (error) => error.code === 'audio')
  await assert.rejects(asr.startImport({ name: 'a.mp3', type: 'audio/mpeg', bytes: 10, durationMs: constants.MAX_AUDIO_MS + 1 }),
    (error) => error.code === 'too-long')
  await assert.rejects(asr.startImport({ name: 'a.mp3', type: 'audio/mpeg', bytes: constants.MAX_AUDIO_BYTES + 1, durationMs: 1000 }),
    (error) => error.code === 'too-large')
})

test('chunks have to arrive in order and within the declared size', async () => {
  const { id } = await receive()
  await assert.rejects(asr.appendChunk(id, 'original', 5, Buffer.from('x')),
    (error) => error.code === 'bad-chunk', 'a gap in the sequence is not accepted')
  const fresh = await asr.startImport({ name: 'pcm.mp3', type: 'audio/mpeg', bytes: 1024, durationMs: 100 })
  await assert.rejects(asr.appendChunk(fresh.id, 'pcm', 0, Buffer.alloc(3)),
    (error) => error.code === 'bad-chunk', 'an odd byte count is not a whole sample')
  const big = await asr.startImport({
    name: 'big.mp3', type: 'audio/mpeg', bytes: constants.MAX_AUDIO_CHUNK + 16, durationMs: 1000,
  })
  await assert.rejects(asr.appendChunk(big.id, 'original', 0, Buffer.alloc(constants.MAX_AUDIO_CHUNK + 1)),
    (error) => error.code === 'too-large')
})

test('one import turns into a transcript, a stored recording and a deleted PCM', async () => {
  const { id, original } = await receive()
  const state = await asr.finishImport(id, async () => ({ text: 'They revive it.', words: FAKE_WORDS }))
  assert.equal(state.state, 'transcribing', 'finishing returns before the model does')
  await asr.waitForJob?.(id)
  const done = await waitFor(id, 'done')
  assert.equal(done.text, 'They revive it.')
  assert.deepEqual(done.words, FAKE_WORDS)
  assert.equal(done.audio.file, `${id}.mp3`)
  assert.equal(done.audio.durationMs, 100)
  const stored = await readFile(join(constants.audioDir(), done.audio.file))
  assert.deepEqual(stored, original, 'the recording is kept byte for byte')
  assert.equal(existsSync(join(constants.importDir(), id)), false, 'the half-received copy is gone')
})

test('a recogniser that fails leaves an explained error instead of a hang', async () => {
  const { id } = await receive()
  await asr.finishImport(id, async () => { throw new Error('no English speech was found') })
  const failed = await waitFor(id, 'error')
  assert.match(failed.error, /no English speech/)
  assert.equal(failed.code, 'model', 'a plain failure is the model, not the file')
})

test('an engine that is not installed is reported as such, not as a bad recording', async () => {
  const { id } = await receive()
  await asr.finishImport(id, async () => { throw new asr.ImportError('engine-missing', 'the local engine is not installed') })
  const failed = await waitFor(id, 'error')
  assert.equal(failed.code, 'engine-missing')
})

test('cancelling an import removes its half-received files', async () => {
  const { id } = await receive()
  asr.cancelImport(id)
  assert.throws(() => asr.importStatus(id), (error) => error.code === 'no-import')
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.equal(existsSync(join(constants.importDir(), id)), false)
})

test('a stored recording is served only under the name the host wrote', async () => {
  const { id } = await receive()
  await asr.finishImport(id, async () => ({ text: 'They revive it.', words: FAKE_WORDS }))
  const done = await waitFor(id, 'done')
  const found = await asr.audioFile(done.audio.file)
  assert.ok(found !== null, 'the file resolves')
  assert.equal(found.type, 'audio/mpeg')
  assert.equal(await asr.audioFile('../../library.json'), null, 'a path is not a file name')
  assert.equal(await asr.audioFile('deadbeef.mp3'), null, 'a missing recording is not a 500')
})

test('byte ranges are what an audio element seeks by', () => {
  assert.deepEqual(routes.parseRange('bytes=0-9', 100), { start: 0, end: 9 })
  assert.deepEqual(routes.parseRange('bytes=10-', 100), { start: 10, end: 99 })
  assert.deepEqual(routes.parseRange('bytes=-10', 100), { start: 90, end: 99 })
  assert.deepEqual(routes.parseRange('bytes=0-999', 100), { start: 0, end: 99 }, 'a range past the end is clamped')
  assert.equal(routes.parseRange(undefined, 100), null, 'no header means the whole file')
  assert.equal(routes.parseRange('bytes=500-', 100), 'invalid', 'a range past the start is unsatisfiable')
  assert.equal(routes.parseRange('items=0-1', 100), 'invalid')
})

/** Poll the import until it leaves a transitional state. */
async function waitFor(id, state, timeout = 2000) {
  const started = Date.now()
  for (;;) {
    const status = asr.importStatus(id)
    if (status.state === state) return status
    if (status.state === 'error' && state === 'done') {
      assert.fail(`the import failed instead of finishing: ${status.error}`)
    }
    if (Date.now() - started > timeout) assert.fail(`the import stayed in ${status.state}`)
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}