import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'

import { loadProductConfig } from './config.mjs'

const XAI_IMAGE_URL = 'https://api.x.ai/v1/images/generations'

function redactSecret(text, secret) {
  if (!secret || !text) return String(text ?? '')
  return String(text).replaceAll(secret, '[REDACTED]')
}

// Optional image/cover generator via llm-gateway POST /v1/images/generations
// (xai/grok-imagine-image-2.0) or direct xAI API.
export async function generateCover(projectDir, opts = {}) {
  const dir = resolve(projectDir)
  const config = await loadProductConfig(dir, opts.configPath)
  const prompt = opts.prompt
  if (!prompt) throw new Error('--prompt is required for vidforge cover')

  const aspectRatio = opts.aspectRatio || '16:9'
  const resolution = opts.resolution || '1k'
  const quality = opts.quality || 'low'
  const outPath = resolve(opts.out || `${dir}/build/cover-${aspectRatio.replace(':', 'x')}.png`)

  const gatewayUrl = opts.gatewayUrl || config.tts?.gatewayUrl || process.env.LLM_GATEWAY_URL
  const gatewayToken = opts.gatewayToken || config.tts?.gatewayToken || process.env.LLM_GATEWAY_TOKEN
  const xaiKey = opts.xaiApiKey || process.env.XAI_API_KEY

  const useGateway = Boolean(gatewayUrl && gatewayToken && !opts.direct)
  const url = useGateway ? `${gatewayUrl.replace(/\/$/, '')}/v1/images/generations` : XAI_IMAGE_URL
  const apiKey = useGateway ? gatewayToken : xaiKey
  if (!apiKey) {
    throw new Error('No image generation credentials. Set LLM_GATEWAY_URL + LLM_GATEWAY_TOKEN or XAI_API_KEY.')
  }

  const body = {
    model: useGateway ? (opts.model || 'xai/grok-imagine-image-2.0') : (opts.model || 'grok-imagine-image-2.0').replace(/^xai\//, ''),
    prompt,
    aspect_ratio: aspectRatio,
    resolution,
    quality,
    ...(useGateway ? {} : { response_format: 'b64_json', n: 1 }),
  }

  const fetchImpl = opts.fetchImpl || globalThis.fetch
  const resp = await fetchImpl(url, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
      ...(useGateway ? { 'X-Task-Type': 'image_generation', 'X-Feature': 'vidforge' } : {}),
    },
    body: JSON.stringify(body),
  })

  if (!resp.ok) {
    const detail = redactSecret(await resp.text().catch(() => ''), apiKey)
    throw new Error(`Image generation failed (${resp.status}): ${detail.slice(0, 400)}`)
  }

  const data = await resp.json()
  let b64 = data.b64_image || data.data?.[0]?.b64_json
  if (!b64 && data.data?.[0]?.url) {
    const imgResp = await fetchImpl(data.data[0].url)
    if (!imgResp.ok) throw new Error(`Failed downloading generated image (${imgResp.status})`)
    b64 = Buffer.from(await imgResp.arrayBuffer()).toString('base64')
  }
  if (!b64) throw new Error('Image generation response contained neither b64_image nor data[0]')

  mkdirSync(dirname(outPath), { recursive: true })
  writeFileSync(outPath, Buffer.from(b64, 'base64'))
  return { outPath, model: data.model_used || body.model }
}
