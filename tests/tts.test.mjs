import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { buildVoiceForLang, resolveTtsTransport, synthesizeClip } from '../lib/tts.mjs'

describe('xAI TTS client and caching', () => {
  it('test_gateway_tts_sends_xai_grok_tts_with_timestamps_and_decodes_base64', async () => {
    let capturedUrl = ''
    let capturedBody = null
    let capturedHeaders = null
    const fakeAudio = Buffer.from('fake-mp3-bytes')

    const mockFetch = async (url, init) => {
      capturedUrl = url
      capturedHeaders = init.headers
      capturedBody = JSON.parse(init.body)
      return new Response(
        JSON.stringify({
          audio_base64: fakeAudio.toString('base64'),
          model_used: 'xai/grok-tts',
          format: 'mp3',
          duration: 1.4,
          audio_timestamps: {
            graph_chars: ['H', 'i'],
            graph_times: [[0.0, 0.2], [0.2, 0.4]],
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      )
    }

    const transport = resolveTtsTransport(
      { tts: { model: 'xai/grok-tts' } },
      { gatewayUrl: 'http://127.0.0.1:18090', gatewayToken: 'secret-token' }
    )
    const res = await synthesizeClip({
      text: 'Hi',
      lang: 'en',
      voiceId: 'eve',
      transport,
      fetchImpl: mockFetch,
    })

    assert.equal(capturedUrl, 'http://127.0.0.1:18090/v1/tts')
    assert.equal(capturedHeaders.Authorization, 'Bearer secret-token')
    assert.equal(capturedBody.model, 'xai/grok-tts')
    assert.equal(capturedBody.with_timestamps, true)
    assert.equal(capturedBody.language, 'en')
    assert.deepEqual(res.audioBytes, fakeAudio)
    assert.equal(res.duration, 1.4)
  })

  it('test_direct_xai_error_redacts_api_key', async () => {
    const secret = 'xai-super-secret-999'
    const mockFetch = async () => new Response(`Invalid key ${secret}`, { status: 401 })

    const transport = resolveTtsTransport({}, { direct: true, xaiApiKey: secret })
    await assert.rejects(
      () => synthesizeClip({ text: 'Hello', lang: 'en', transport, fetchImpl: mockFetch }),
      err => !err.message.includes(secret) && err.message.includes('[REDACTED]')
    )
  })

  it('test_voice_build_caches_unchanged_steps_across_runs', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'vidforge-tts-'))
    try {
      writeFileSync(
        join(dir, 'script.yaml'),
        [
          'slug: demo',
          'languages:',
          '  ru:',
          '    title: Демо',
          '    steps:',
          '      open: Откройте раздел базы знаний.',
          '      save: Нажмите кнопку Добавить.',
        ].join('\n')
      )

      const first = await buildVoiceForLang(dir, 'ru', { mock: true })
      const second = await buildVoiceForLang(dir, 'ru', { mock: true })

      assert.equal(first.apiCalls, 2)
      assert.equal(first.cacheHits, 0)
      assert.equal(second.apiCalls, 0)
      assert.equal(second.cacheHits, 2)
      assert.ok(second.manifest.steps.open.duration > 1.0)
      assert.ok(second.manifest.steps.open.words.length === 4)
      assert.equal(second.manifest.steps.open.voiceId, 'eve')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('test_string_step_in_script_yaml_sends_valid_default_speed_not_zero', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'vidforge-tts-speed-'))
    let sentBody = null
    try {
      writeFileSync(
        join(dir, 'script.yaml'),
        'slug: s\nlanguages:\n  en:\n    steps:\n      one: Hello world.\n'
      )
      const mockFetch = async (_url, init) => {
        sentBody = JSON.parse(init.body)
        return new Response(
          JSON.stringify({ audio: Buffer.from('x').toString('base64'), audio_format: 'mp3', duration: 1.0 }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        )
      }
      await assert.rejects(
        () => buildVoiceForLang(dir, 'en', { direct: true, xaiApiKey: 'test-key', fetchImpl: mockFetch })
      )
      assert.equal(sentBody.speed, 1)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
