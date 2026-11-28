import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

import { loadProductConfig, loadScriptYaml } from './config.mjs'
import { approximateWordTimings, cleanDisplayText, extractWordTimings } from './timestamps.mjs'

const XAI_TTS_URL = 'https://api.x.ai/v1/tts'

function redactSecret(text, secret) {
  if (!secret || !text) return String(text ?? '')
  return String(text).replaceAll(secret, '[REDACTED]')
}

export function probeDurationSeconds(mediaPath) {
  const out = execFileSync('ffprobe', [
    '-v', 'error',
    '-show_entries', 'format=duration',
    '-of', 'default=noprint_wrappers=1:nokey=1',
    mediaPath,
  ], { encoding: 'utf8' }).trim()
  const val = Number(out)
  if (!Number.isFinite(val) || val <= 0) {
    throw new Error(`Could not probe duration of ${mediaPath}: "${out}"`)
  }
  return val
}

// Convert provider audio to 48kHz stereo WAV normalized to -16 LUFS / -1.5 dBTP.
// Uncompressed WAV avoids MP3 encoder priming padding (~26-50ms) that drifts across cuts.
export function normalizeToWav(inputPath, outputWavPath) {
  execFileSync('ffmpeg', [
    '-y', '-loglevel', 'error',
    '-i', inputPath,
    '-af', 'loudnorm=I=-16:TP=-1.5:LRA=11',
    '-ac', '2', '-ar', '48000', '-c:a', 'pcm_s16le',
    outputWavPath,
  ])
  return probeDurationSeconds(outputWavPath)
}

export function resolveTtsTransport(config, opts = {}) {
  if (opts.mock) return { mode: 'mock' }

  const gatewayUrl = opts.gatewayUrl || config.tts?.gatewayUrl || process.env.LLM_GATEWAY_URL
  const gatewayToken = opts.gatewayToken || config.tts?.gatewayToken || process.env.LLM_GATEWAY_TOKEN
  const xaiKey = opts.xaiApiKey || process.env.XAI_API_KEY

  if (opts.direct && xaiKey) {
    return { mode: 'xai-direct', url: XAI_TTS_URL, apiKey: xaiKey }
  }
  if (gatewayUrl && gatewayToken && !opts.direct) {
    return {
      mode: 'gateway',
      url: `${gatewayUrl.replace(/\/$/, '')}/v1/tts`,
      apiKey: gatewayToken,
      model: config.tts?.model || 'xai/grok-tts',
    }
  }
  if (xaiKey) {
    return { mode: 'xai-direct', url: XAI_TTS_URL, apiKey: xaiKey }
  }
  throw new Error(
    'No TTS credentials configured. Set LLM_GATEWAY_URL + LLM_GATEWAY_TOKEN, or XAI_API_KEY, or pass --mock for offline testing.'
  )
}

export async function synthesizeClip({
  text,
  lang,
  voiceId = 'eve',
  speed = 1.0,
  format = 'mp3',
  sampleRate = 24000,
  bitRate = 128000,
  transport,
  fetchImpl = globalThis.fetch,
}) {
  if (transport.mode === 'mock') {
    const words = cleanDisplayText(text).split(/\s+/).filter(Boolean)
    const duration = Number(Math.max(1.6, 0.45 + words.length * 0.34).toFixed(2))
    return {
      audioBytes: null,
      format: 'wav',
      duration,
      audioTimestamps: null,
      words: approximateWordTimings(text, duration),
      mock: true,
    }
  }

  let body
  const headers = {
    Authorization: `Bearer ${transport.apiKey}`,
    'Content-Type': 'application/json',
  }

  if (transport.mode === 'gateway') {
    headers['X-Task-Type'] = 'tts'
    headers['X-Feature'] = 'vidforge'
    body = {
      model: transport.model || 'xai/grok-tts',
      text,
      voice_id: voiceId,
      language: lang,
      format,
      sample_rate: sampleRate,
      bit_rate: format === 'mp3' ? bitRate : undefined,
      speed,
      with_timestamps: true,
    }
  } else {
    const outputFormat = { codec: format, sample_rate: sampleRate }
    if (format === 'mp3') outputFormat.bit_rate = bitRate
    body = {
      text,
      voice_id: voiceId,
      language: lang,
      output_format: outputFormat,
      speed,
      with_timestamps: true,
    }
  }

  const resp = await fetchImpl(transport.url, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
  })

  if (!resp.ok) {
    const detail = redactSecret(await resp.text().catch(() => ''), transport.apiKey)
    throw new Error(`TTS request failed (${resp.status}) via ${transport.mode}: ${detail.slice(0, 400)}`)
  }

  const contentType = resp.headers.get('content-type') || ''
  if (contentType.includes('application/json')) {
    const data = await resp.json()
    const b64 = data.audio_base64 || data.audio
    if (!b64) throw new Error(`TTS JSON response missing audio payload (${transport.mode})`)
    return {
      audioBytes: Buffer.from(b64, 'base64'),
      format: data.format || data.audio_format || format,
      duration: typeof data.duration === 'number' ? data.duration : null,
      audioTimestamps: data.audio_timestamps || null,
      mock: false,
    }
  }

  const arr = await resp.arrayBuffer()
  return {
    audioBytes: Buffer.from(arr),
    format,
    duration: null,
    audioTimestamps: null,
    mock: false,
  }
}

function writeMockWav(outputPath, durationSeconds) {
  // Very quiet low sine tone (-42 dBFS) so loudnorm / ffprobe sees real non-silent audio stream
  execFileSync('ffmpeg', [
    '-y', '-loglevel', 'error',
    '-f', 'lavfi',
    '-i', `sine=frequency=220:sample_rate=48000:duration=${durationSeconds.toFixed(3)}`,
    '-af', 'volume=-42dB',
    '-ac', '2', '-ar', '48000', '-c:a', 'pcm_s16le',
    outputPath,
  ])
  return probeDurationSeconds(outputPath)
}

export function ttsCacheKey(params) {
  return createHash('sha256').update(JSON.stringify(params)).digest('hex').slice(0, 16)
}

export async function buildVoiceForLang(projectDir, lang, opts = {}) {
  const dir = resolve(projectDir)
  const config = await loadProductConfig(dir, opts.configPath)
  const script = loadScriptYaml(dir)
  const langBlock = script.languages?.[lang]
  if (!langBlock) {
    throw new Error(`Language "${lang}" not found in ${dir}/script.yaml (available: ${Object.keys(script.languages || {}).join(', ')})`)
  }

  const transport = resolveTtsTransport(config, opts)
  const voiceId = opts.voice || langBlock.voice || config.tts.voiceByLang[lang] || config.tts.voiceByLang.default || 'eve'
  const speed = Number(opts.speed ?? langBlock.speed ?? config.tts.speed ?? 1.0)
  const format = config.tts.format || 'mp3'
  const sampleRate = config.tts.sampleRate || 24000
  const bitRate = config.tts.bitRate || 128000

  const buildDir = join(dir, 'build')
  const cacheDir = join(buildDir, 'tts-cache')
  const audioDir = join(buildDir, `audio-${lang}`)
  mkdirSync(cacheDir, { recursive: true })
  mkdirSync(audioDir, { recursive: true })

  const stepEntries = Object.entries(langBlock.steps || {})
  if (!stepEntries.length) {
    throw new Error(`No steps defined under languages.${lang}.steps in script.yaml`)
  }

  const manifestSteps = {}
  let cacheHits = 0
  let apiCalls = 0

  for (const [stepId, rawValue] of stepEntries) {
    const text = typeof rawValue === 'string' ? rawValue.trim() : String(rawValue?.text ?? '').trim()
    const captionOverride = typeof rawValue === 'object' && rawValue?.caption ? String(rawValue.caption).trim() : null
    const stepVoice = (typeof rawValue === 'object' && rawValue?.voice) ? rawValue.voice : voiceId
    const stepSpeed = Number((typeof rawValue === 'object' && rawValue?.speed != null ? rawValue.speed : null) ?? speed)

    const wavPath = join(audioDir, `${stepId}.wav`)
    if (!text) {
      // Silent step explicitly allowed
      const dur = writeMockWav(wavPath, 1.0)
      manifestSteps[stepId] = {
        id: stepId,
        text: '',
        displayText: captionOverride || '',
        wav: wavPath,
        duration: dur,
        words: [],
        cached: true,
      }
      continue
    }

    const key = ttsCacheKey({
      mode: transport.mode,
      model: transport.model || 'grok-tts',
      text,
      lang,
      voiceId: stepVoice,
      speed: stepSpeed,
      format,
      sampleRate,
      bitRate,
    })
    const cachedWav = join(cacheDir, `${key}.wav`)
    const cachedMeta = join(cacheDir, `${key}.json`)

    let meta
    if (!opts.noCache && existsSync(cachedWav) && existsSync(cachedMeta)) {
      meta = JSON.parse(readFileSync(cachedMeta, 'utf8'))
      writeFileSync(wavPath, readFileSync(cachedWav))
      cacheHits++
    } else {
      const result = await synthesizeClip({
        text,
        lang,
        voiceId: stepVoice,
        speed: stepSpeed,
        format,
        sampleRate,
        bitRate,
        transport,
        fetchImpl: opts.fetchImpl,
      })
      apiCalls++

      let duration
      if (result.mock) {
        duration = writeMockWav(cachedWav, result.duration)
      } else {
        const rawPath = join(cacheDir, `${key}.raw.${result.format || format}`)
        writeFileSync(rawPath, result.audioBytes)
        duration = normalizeToWav(rawPath, cachedWav)
      }
      writeFileSync(wavPath, readFileSync(cachedWav))

      const words = result.words || extractWordTimings(text, duration, result.audioTimestamps)
      meta = {
        duration: Number(duration.toFixed(4)),
        words,
        hasExactTimestamps: Boolean(result.audioTimestamps?.graph_chars?.length),
        voiceId: stepVoice,
        speed: stepSpeed,
        transport: transport.mode,
      }
      writeFileSync(cachedMeta, JSON.stringify(meta, null, 2))
    }

    manifestSteps[stepId] = {
      id: stepId,
      text,
      displayText: captionOverride || cleanDisplayText(text),
      wav: wavPath,
      duration: meta.duration,
      words: meta.words,
      hasExactTimestamps: meta.hasExactTimestamps,
      voiceId: meta.voiceId,
    }
  }

  const manifest = {
    version: 1,
    slug: script.slug || script.id || 'tutorial',
    lang,
    title: langBlock.title || script.title || '',
    subtitle: langBlock.subtitle || '',
    stepLabel: langBlock.stepLabel || (lang === 'ru' ? 'Шаг' : 'Step'),
    transport: transport.mode,
    voiceId,
    generatedAt: new Date().toISOString(),
    steps: manifestSteps,
  }

  const manifestPath = join(buildDir, `audio-${lang}.json`)
  writeFileSync(manifestPath, JSON.stringify(manifest, null, 2))
  return { manifestPath, manifest, cacheHits, apiCalls }
}
