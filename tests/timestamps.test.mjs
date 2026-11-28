import { describe, it } from 'node:test'
import assert from 'node:assert/strict'

import { buildWebVtt, chunkWordsToCues, cleanDisplayText, extractWordTimings } from '../lib/timestamps.mjs'

describe('xAI character timestamps to word cues and WebVTT', () => {
  it('test_cyrillic_xai_timestamps_convert_to_exact_word_timings_and_strip_speech_tags', () => {
    const raw = 'Откройте [pause] базу знаний.'
    const chars = [...raw]
    const times = chars.map((_, idx) => [Number((idx * 0.05).toFixed(2)), Number(((idx + 1) * 0.05).toFixed(2))])

    const words = extractWordTimings(raw, 2.0, { graph_chars: chars, graph_times: times })

    assert.deepEqual(words.map(w => w.word), ['Откройте', 'базу', 'знаний.'])
    assert.equal(words[0].start, 0)
    assert.equal(words[0].end, 0.4)
    assert.equal(cleanDisplayText(raw), 'Откройте базу знаний.')
  })

  it('test_missing_timestamps_fall_back_to_proportional_word_timings_and_valid_vtt', () => {
    const words = extractWordTimings('Add a knowledge entry and click Save.', 3.0, null)
    const cues = chunkWordsToCues(words, { maxWords: 4, maxChars: 24 })
    const vtt = buildWebVtt(cues)

    assert.equal(words.length, 7)
    assert.equal(words[0].start, 0)
    assert.equal(words.at(-1).end, 3)
    assert.ok(cues.length >= 2)
    assert.ok(vtt.startsWith('WEBVTT\n\n'))
    assert.match(vtt, /\d{2}:\d{2}:\d{2}\.\d{3} --> \d{2}:\d{2}:\d{2}\.\d{3}/)
  })

  it('test_chunking_carries_trailing_preposition_onto_next_cue', () => {
    const words = ['Введите', 'короткое', 'название', 'записи', '—', 'одна', 'тема', 'на', 'карточку.']
      .map((word, idx) => ({ word, start: idx * 0.4, end: (idx + 1) * 0.4 }))

    const cues = chunkWordsToCues(words, { maxWords: 9, maxChars: 48 })

    assert.ok(!cues[0].text.endsWith(' на'))
    assert.ok(cues[1].text.startsWith('на '))
  })
})
