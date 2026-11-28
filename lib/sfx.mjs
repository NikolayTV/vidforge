import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
export const SFX_DIR = join(repoRoot, 'assets', 'sfx')

// Synthesize minimal CC0 UI click & step transition WAVs so the toolkit works
// offline with zero third-party SFX licensing risk.
export function ensureBuiltinSfx() {
  mkdirSync(SFX_DIR, { recursive: true })
  const clickPath = join(SFX_DIR, 'click.wav')
  const stepPath = join(SFX_DIR, 'step.wav')

  if (!existsSync(clickPath)) {
    execFileSync('ffmpeg', [
      '-y', '-loglevel', 'error',
      '-f', 'lavfi',
      '-i', "aevalsrc='(0.65*sin(2*PI*1250*t)+0.35*sin(2*PI*2400*t))*exp(-90*t)':s=48000:d=0.055",
      '-ac', '2', '-ar', '48000', '-c:a', 'pcm_s16le',
      clickPath,
    ])
  }

  if (!existsSync(stepPath)) {
    execFileSync('ffmpeg', [
      '-y', '-loglevel', 'error',
      '-f', 'lavfi',
      '-i', "aevalsrc='0.45*sin(2*PI*660*t)*exp(-24*t)+0.35*sin(2*PI*990*t)*exp(-30*max(0,t-0.025))*gte(t,0.025)':s=48000:d=0.14",
      '-ac', '2', '-ar', '48000', '-c:a', 'pcm_s16le',
      stepPath,
    ])
  }

  return { click: clickPath, step: stepPath }
}

export function measureAudioLevels(audioPath) {
  const res = spawnSync('ffmpeg', [
    '-hide_banner', '-i', audioPath,
    '-af', 'volumedetect',
    '-f', 'null', '-',
  ], { encoding: 'utf8' })
  const stderr = res.stderr || ''
  const meanMatch = stderr.match(/mean_volume:\s*([-\d.]+)\s*dB/)
  const maxMatch = stderr.match(/max_volume:\s*([-\d.]+)\s*dB/)
  return {
    meanDb: meanMatch ? Number(meanMatch[1]) : -20,
    maxDb: maxMatch ? Number(maxMatch[1]) : -6,
  }
}

export function measureIntegratedLufs(audioPath) {
  const res = spawnSync('ffmpeg', [
    '-hide_banner', '-i', audioPath,
    '-af', 'loudnorm=I=-16:TP=-1.5:LRA=11:print_format=json',
    '-f', 'null', '-',
  ], { encoding: 'utf8' })
  const stderr = res.stderr || ''
  const jsonStart = stderr.lastIndexOf('{')
  const jsonEnd = stderr.lastIndexOf('}')
  if (jsonStart === -1 || jsonEnd <= jsonStart) return null
  try {
    const parsed = JSON.parse(stderr.slice(jsonStart, jsonEnd + 1))
    return {
      inputI: Number(parsed.input_i),
      inputTp: Number(parsed.input_tp),
      inputLra: Number(parsed.input_lra),
    }
  } catch {
    return null
  }
}
