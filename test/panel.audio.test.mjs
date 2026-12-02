/**
 * Dialogues that came from a recording: importing one, reading it back, and the
 * two ways an audio dialogue can be played.
 *
 * The recogniser is the host's business (and is faked there); what these tests
 * pin is the panel's half — the decode, the two upload streams, the sentence
 * times that come back with the text, and the transport that uses them.
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { launchPanel } from './harness.mjs'

/** A dialogue that was imported from a recording, with its sentence times. */
const AUDIO_STATE = {
  version: 3,
  activeId: 'doc-1',
  items: [{
    id: 'doc-1',
    title: 'A talk about the dream',
    text: 'They revive it.\nThe dream returns.',
    index: 0,
    mode: 'article',
    createdAt: 1,
    updatedAt: 1,
    audio: { file: 'import1.mp3', name: 'talk.mp3', bytes: 8, durationMs: 3000 },
    sync: { starts: [0, 1400], ends: [1000, 2600] },
  }],
}

const playButton = (api) => api.q('.er-play')
const currentLine = (api) => api.q('.er-passage[aria-current="true"] .er-line')?.textContent ?? ''

/** Hand one file to the editor's hidden input, the way a picker does. */
async function pickAudio(api, name = 'talk.mp3', bytes = 8) {
  const input = api.q('.er-file')
  assert.ok(input !== null, 'the editor has a file input')
  const file = new window.File([new Uint8Array(bytes)], name, { type: 'audio/mpeg' })
  Object.defineProperty(input, 'files', { value: [file], configurable: true })
  await api.change(input)
}

test('a recording is imported, transcribed into the draft, and saved with its audio', async () => {
  const api = await launchPanel({ state: { version: 3, items: [] } })
  try {
    await pickAudio(api)
    await api.waitFor(() => api.q('.er-import-done') !== null, { label: 'the transcript', timeout: 8000 })
    assert.match(api.text('.er-import-done'), /2 sentences/, 'the panel says what came back')
    assert.match(api.q('.er-textarea').value, /They revive it\./, 'the text lands in the editor')
    assert.match(api.q('.er-textarea').value, /The dream returns\./)

    const uploads = api.host.import.chunks
    assert.deepEqual(uploads.map((chunk) => chunk.kind), ['original', 'pcm'],
      'the recording and the samples it decodes to both travel')
    assert.equal(uploads[1].length, 64000, 'two seconds at 16 kHz mono is 64 kB of Int16')

    const start = api.qa('button').find((node) => node.textContent.trim() === 'Start reading')
    assert.ok(start !== undefined)
    await api.click(start)
    await api.waitFor(() => api.q('.er-passage') !== null, { label: 'the reader' })
    await api.waitFor(() => api.host.store?.items?.length > 0, { label: 'the saved library' })

    const saved = api.host.store.items[0]
    assert.equal(saved.audio.file, 'import1.mp3', 'the dialogue keeps its recording')
    assert.deepEqual(saved.sync.starts, [0, 1560], 'a start snaps to the pause the speaker left')
    assert.deepEqual(saved.sync.ends, [1000, 2600])

    await api.click(api.q('button.er-glyph[title="Library"]'))
    assert.equal(api.text('.er-badge'), 'AUDIO', 'the library marks a row that came from audio')
    assert.match(api.text('.er-entry-meta'), /0:03/, 'and shows how long the recording is')
  } finally {
    await api.unmount()
  }
})

test('an audio dialogue opens on its recording and follows the sentences', async () => {
  const api = await launchPanel({ state: AUDIO_STATE })
  try {
    const switchToRecording = api.q('.er-seg-source')
    assert.ok(switchToRecording !== null, 'an audio dialogue offers both transports')
    await api.click(playButton(api))
    await api.waitFor(() => playButton(api)?.getAttribute('aria-label') === 'Pause', { label: 'playback to start' })
    const audio = api.q('audio')
    assert.match(audio.src, /\/api-dsh-english-reader\/audio\?file=import1\.mp3/, 'the recording is what plays')
    assert.equal(audio.currentTime, 0, 'it starts at the first sentence')

    // The media clock crossing a sentence start is what moves the highlight.
    audio.currentTime = 1.5
    await api.waitFor(() => currentLine(api) === 'The dream returns.', { label: 'the second sentence' })
    assert.equal(playButton(api)?.getAttribute('aria-label'), 'Pause', 'the recording keeps playing')
  } finally {
    await api.unmount()
  }
})

test('the same dialogue can be read by the engine instead', async () => {
  const api = await launchPanel({ state: AUDIO_STATE })
  try {
    const voice = api.qa('.er-seg-source .er-seg-btn').find((node) => node.textContent.trim() === 'Voice')
    assert.ok(voice !== undefined, 'the switch names the synthesized voice')
    await api.click(voice)
    assert.equal(voice.getAttribute('aria-pressed'), 'true')
    await api.click(playButton(api))
    await api.waitFor(() => api.host.calls.some((call) => call.path === '/api-dsh-english-reader/tts'),
      { label: 'a synthesis request' })
    assert.doesNotMatch(api.q('audio').src, /\/audio\?file=/,
      'the engine speaks, so the recording is not the source')
  } finally {
    await api.unmount()
  }
})

test('editing the text of an audio dialogue keeps the recording but drops its times', async () => {
  const api = await launchPanel({ state: AUDIO_STATE })
  try {
    await api.click(api.q('button.er-glyph[title="Library"]'))
    await api.click(api.q('.er-entry .er-entry-open'))
    await api.click(api.q('button.er-glyph[title="Edit text"]'))
    await api.type(api.q('.er-textarea'), 'Their dream returns.')
    const save = api.qa('button').find((node) => node.textContent.trim() === 'Save and read')
    await api.click(save)
    await api.waitFor(() => api.q('.er-passage') !== null, { label: 'the reader' })
    await api.waitFor(() => api.host.store?.items?.[0]?.sync === null, { label: 'the save without times' })
    const saved = api.host.store.items[0]
    assert.equal(saved.audio.file, 'import1.mp3', 'the recording is still there')
    assert.equal(saved.sync, null, 'but the old sentence times would now be wrong')
    assert.equal(api.q('.er-seg-source'), null, 'so the reader offers only the engine')
  } finally {
    await api.unmount()
  }
})

test('deleting an audio dialogue deletes its recording', async () => {
  const api = await launchPanel({ state: AUDIO_STATE })
  try {
    await api.click(api.q('button.er-glyph[title="Library"]'))
    const remove = api.q('.er-entry-del')
    await api.click(remove)
    await api.click(api.q('.er-entry-del'))
    await api.waitFor(() => api.host.audioDeleted > 0, { label: 'the recording delete' })
    await api.waitFor(() => api.host.store?.items?.length === 0, { label: 'the emptied library' })
  } finally {
    await api.unmount()
  }
})