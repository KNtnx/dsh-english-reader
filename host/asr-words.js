/**
 * Turning Whisper's segments into word times.
 *
 * The ONNX export of Whisper has no cross attentions, so transformers.js cannot
 * give word-level timestamps: asking for them fails the whole request. What the
 * model does give is one chunk per ~30 s window with its start and end, so the
 * words inside a window are spread across it by length.
 *
 * Word times are only good enough to match the text; a sentence's start is
 * refined later, in `snapStarts`, by the pauses this module also reports.
 * Snapping every word border instead pulled whole sentences onto one pause.
 *
 * Both functions are pure and take plain arrays, so `test/asr.test.mjs` can
 * check them without a model.
 */

/** Frame length used to follow loudness, in seconds. */
const FRAME_S = 0.02

/** A gap shorter than this is not a pause between sentences. */
const MIN_PAUSE_S = 0.12

/**
 * Where the speaker stopped, as midpoints in milliseconds.
 * @param {Float32Array} samples - mono 16 kHz audio.
 * @param {number} rate - its sample rate.
 * @returns {number[]} pause midpoints, in order.
 */
export function pauseTimes(samples, rate = 16000) {
  const frame = Math.max(1, Math.round(rate * FRAME_S))
  const levels = []
  for (let at = 0; at + frame <= samples.length; at += frame) {
    let sum = 0
    for (let index = at; index < at + frame; index += 1) sum += samples[index] * samples[index]
    levels.push(Math.sqrt(sum / frame))
  }
  if (levels.length === 0) return []
  const sorted = [...levels].sort((left, right) => left - right)
  const floor = sorted[Math.floor(sorted.length * 0.2)] ?? 0
  const ceiling = sorted[Math.floor(sorted.length * 0.95)] ?? 0
  // Relative to both the noise floor and the loudest speech, so a quiet
  // recording and a loud one both yield the same gaps.
  const threshold = Math.max(0.008, Math.min(ceiling * 0.25, floor * 3 + 0.004))
  const pauses = []
  let run = null
  for (let at = 0; at < levels.length; at += 1) {
    if (levels[at] <= threshold) {
      if (run === null) run = at
      continue
    }
    if (run !== null) {
      if ((at - run) * FRAME_S >= MIN_PAUSE_S) pauses.push(Math.round(((run + at) / 2) * FRAME_S * 1000))
      run = null
    }
  }
  return pauses
}

/**
 * Spread one segment's text over its span, one entry per word.
 * @param {string} text - the segment's text.
 * @param {number} start - segment start, in ms.
 * @param {number} end - segment end, in ms.
 * @returns {Array<{text: string, start: number, end: number}>} the words.
 */
function spread(text, start, end) {
  const tokens = String(text).trim().split(/\s+/).filter((token) => token !== '')
  const total = tokens.reduce((sum, token) => sum + token.length + 1, 0)
  const words = []
  let used = 0
  for (const token of tokens) {
    const from = start + ((end - start) * used) / total
    used += token.length + 1
    const to = start + ((end - start) * used) / total
    words.push({ text: token, start: Math.round(from), end: Math.round(to) })
  }
  return words
}

/**
 * The word times the panel aligns sentences against.
 * @param {any} output - the pipeline result (`{chunks: [{text, timestamp}]}`).
 * @returns {Array<{text: string, start: number, end: number}>} words in order.
 */
export function wordsFromChunks(output) {
  const chunks = Array.isArray(output?.chunks) ? output.chunks : []
  const words = []
  for (const chunk of chunks) {
    const text = String(chunk?.text ?? '').trim()
    if (text === '') continue
    const span = Array.isArray(chunk?.timestamp) ? chunk.timestamp : []
    const start = Number(span[0])
    const end = Number(span[1])
    if (!Number.isFinite(start)) continue
    // A one-word chunk with a start and an end is already a word time.
    const single = text.split(/\s+/).filter((token) => token !== '').length === 1
    if (single && Number.isFinite(end) && end > start) {
      words.push({ text, start: Math.round(start * 1000), end: Math.round(end * 1000) })
      continue
    }
    const to = Number.isFinite(end) && end > start ? end : start + 2
    words.push(...spread(text, start * 1000, to * 1000))
  }
  return words
}
