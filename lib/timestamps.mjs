import { formatVttTime } from './fgrid.mjs'

// Strip xAI inline speech control tags like [pause], [laugh], <whisper>, </whisper> from displayed captions.
export function cleanDisplayText(text) {
  return String(text ?? '')
    .replace(/\[(?:pause|long-pause|laugh|chuckle|sigh|gasp|cough|clear-throat|whisper|excited|sad)\]/gi, ' ')
    .replace(/<\/?(?:whisper|soft|loud|slow|fast|emphasis)>/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

// Convert xAI TTS `audio_timestamps` ({ graph_chars, graph_times }) into word-level timings.
// Falls back to character-weighted proportional timing when timestamps are absent or malformed.
export function extractWordTimings(text, durationSeconds, audioTimestamps) {
  const duration = Math.max(0.1, Number(durationSeconds || 0))
  const chars = audioTimestamps?.graph_chars
  const times = audioTimestamps?.graph_times

  if (Array.isArray(chars) && Array.isArray(times) && chars.length > 0 && chars.length === times.length) {
    const words = []
    let buf = ''
    let wordStart = null
    let wordEnd = null
    let inBracket = 0
    let inAngle = 0

    const flush = () => {
      const cleaned = buf.trim()
      if (cleaned && wordStart !== null && wordEnd !== null) {
        words.push({
          word: cleaned,
          start: Number(wordStart.toFixed(3)),
          end: Number(Math.max(wordEnd, wordStart + 0.04).toFixed(3)),
        })
      }
      buf = ''
      wordStart = null
      wordEnd = null
    }

    for (let i = 0; i < chars.length; i++) {
      const ch = String(chars[i] ?? '')
      const pair = times[i]
      const t0 = Array.isArray(pair) ? Number(pair[0]) : NaN
      const t1 = Array.isArray(pair) ? Number(pair[1]) : NaN

      if (ch === '[') {
        flush()
        inBracket++
        continue
      }
      if (ch === ']' && inBracket > 0) {
        inBracket--
        continue
      }
      if (ch === '<') {
        flush()
        inAngle++
        continue
      }
      if (ch === '>' && inAngle > 0) {
        inAngle--
        continue
      }
      if (inBracket > 0 || inAngle > 0) continue

      if (/^\s+$/.test(ch) || ch === '') {
        flush()
        continue
      }

      if (wordStart === null && Number.isFinite(t0)) wordStart = t0
      if (Number.isFinite(t1)) wordEnd = t1
      else if (Number.isFinite(t0)) wordEnd = t0 + 0.05
      buf += ch
    }
    flush()
    if (words.length > 0) return words
  }

  return approximateWordTimings(text, duration)
}

export function approximateWordTimings(text, durationSeconds) {
  const cleaned = cleanDisplayText(text)
  const parts = cleaned ? cleaned.split(/\s+/) : []
  if (!parts.length) return []

  const duration = Math.max(0.1, Number(durationSeconds || 0))
  const weights = parts.map(w => Math.max(2, w.length) + (/[.!?]$/.test(w) ? 3 : /[,;:]$/.test(w) ? 1.5 : 0))
  const total = weights.reduce((a, b) => a + b, 0)

  let cursor = 0
  return parts.map((word, idx) => {
    const span = (weights[idx] / total) * duration
    const start = cursor
    const end = idx === parts.length - 1 ? duration : Math.min(duration, cursor + span)
    cursor = end
    return {
      word,
      start: Number(start.toFixed(3)),
      end: Number(Math.max(end, start + 0.04).toFixed(3)),
    }
  })
}

const TRAILING_ORPHANS = new Set([
  'и', 'а', 'в', 'во', 'к', 'ко', 'с', 'со', 'о', 'об', 'у', 'на', 'по', 'за', 'от', 'до', 'из', 'не', 'ни', 'но', 'для', 'или',
  'a', 'an', 'the', 'to', 'of', 'in', 'on', 'at', 'by', 'or', 'and', 'for', 'with',
])

// Group word timings into readable subtitle cues for either landscape (16:9) or vertical (9:16).
export function chunkWordsToCues(words, { maxWords = 8, maxChars = 48 } = {}) {
  if (!Array.isArray(words) || !words.length) return []
  const cues = []
  let current = []
  let charLen = 0

  const flush = () => {
    if (!current.length) return
    cues.push({
      start: current[0].start,
      end: current[current.length - 1].end,
      text: current.map(w => w.word).join(' '),
      words: current,
    })
    current = []
    charLen = 0
  }

  for (const w of words) {
    const nextLen = charLen + (current.length ? 1 : 0) + w.word.length
    const wouldOverflow = current.length >= maxWords || (current.length > 0 && nextLen > maxChars)
    if (wouldOverflow) {
      // Avoid leaving a dangling preposition/conjunction at the end of a cue.
      let carry = null
      if (current.length >= 2 && TRAILING_ORPHANS.has(current[current.length - 1].word.toLowerCase())) {
        carry = current.pop()
      }
      flush()
      if (carry) {
        current.push(carry)
        charLen = carry.word.length
      }
    }
    current.push(w)
    charLen += (current.length > 1 ? 1 : 0) + w.word.length
    if (/[.!?…]$/.test(w.word) && current.length >= 2) flush()
  }
  flush()
  return cues
}

export function buildWebVtt(cues) {
  const lines = ['WEBVTT', '']
  for (const cue of cues) {
    lines.push(`${formatVttTime(cue.start)} --> ${formatVttTime(cue.end)}`)
    lines.push(cue.text)
    lines.push('')
  }
  return lines.join('\n')
}
