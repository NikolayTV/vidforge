import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'

import { measureIntegratedLufs } from './sfx.mjs'

export function probeStreams(videoPath) {
  const raw = execFileSync('ffprobe', [
    '-v', 'error',
    '-show_streams',
    '-show_format',
    '-of', 'json',
    videoPath,
  ], { encoding: 'utf8' })
  return JSON.parse(raw)
}

function detectTailBlack(videoPath, totalDuration) {
  const checkStart = Math.max(0, totalDuration - 0.5)
  const res = spawnSync('ffmpeg', [
    '-hide_banner',
    '-ss', checkStart.toFixed(3),
    '-i', videoPath,
    '-vf', 'blackdetect=d=0.1:pix_th=0.10',
    '-an',
    '-f', 'null', '-',
  ], { encoding: 'utf8' })
  const stderr = res.stderr || ''
  return /black_start:/.test(stderr)
}

export function runQa(videoPath, opts = {}) {
  const target = resolve(videoPath)
  if (!existsSync(target)) throw new Error(`Video not found: ${target}`)

  const plan = opts.planPath && existsSync(opts.planPath)
    ? JSON.parse(readFileSync(opts.planPath, 'utf8'))
    : null

  const probe = probeStreams(target)
  const vStream = (probe.streams || []).find(s => s.codec_type === 'video')
  const aStream = (probe.streams || []).find(s => s.codec_type === 'audio')
  const formatDur = Number(probe.format?.duration || 0)
  const vDur = Number(vStream?.duration || formatDur)
  const aDur = Number(aStream?.duration || 0)
  const sizeBytes = Number(probe.format?.size || 0)

  const checks = []
  const add = (name, pass, detail, severity = 'error') => {
    checks.push({ name, pass, detail, severity })
  }

  add('video_stream', Boolean(vStream), vStream ? `${vStream.codec_name} ${vStream.width}x${vStream.height} ${vStream.pix_fmt}` : 'missing video stream')
  add('codec_h264_8bit', vStream?.codec_name === 'h264' && vStream?.pix_fmt === 'yuv420p', `${vStream?.codec_name}/${vStream?.pix_fmt}`)

  if (plan && !opts.draft) {
    add('resolution_match', vStream?.width === plan.width && vStream?.height === plan.height, `got ${vStream?.width}x${vStream?.height}, expected ${plan.width}x${plan.height}`)
  }

  add('audio_stream', Boolean(aStream), aStream ? `${aStream.codec_name} ${aStream.sample_rate}Hz` : 'missing audio stream')

  if (vStream && aStream) {
    const diff = Math.abs(vDur - aDur)
    add('av_sync_length', diff <= 0.25, `video=${vDur.toFixed(3)}s audio=${aDur.toFixed(3)}s diff=${(diff * 1000).toFixed(0)}ms`)
  }

  const tailBlack = formatDur > 0.6 ? detectTailBlack(target, formatDur) : false
  add('no_black_tail', !tailBlack, tailBlack ? 'black frames detected in final 0.5s' : 'clean tail')

  const lufs = aStream ? measureIntegratedLufs(target) : null
  if (lufs && Number.isFinite(lufs.inputI) && lufs.inputI > -60) {
    const inRange = lufs.inputI >= -22 && lufs.inputI <= -11
    add('loudness_range', inRange, `${lufs.inputI.toFixed(1)} LUFS (TP ${lufs.inputTp.toFixed(1)} dBTP)`, 'warn')
  }

  if (plan?.steps) {
    const flippedSteps = plan.steps.filter(s => s.captionAutoFlipped).map(s => s.id)
    add('safe_zone_guard', true, flippedSteps.length ? `auto-flipped captions to top on: ${flippedSteps.join(', ')}` : 'all captions clear of active bboxes', 'info')
  }

  const failedErrors = checks.filter(c => !c.pass && c.severity === 'error')
  const warnings = checks.filter(c => !c.pass && c.severity === 'warn')
  const report = {
    video: target,
    pass: failedErrors.length === 0,
    duration: Number(formatDur.toFixed(3)),
    sizeMb: Number((sizeBytes / (1024 * 1024)).toFixed(2)),
    checks,
    warnings: warnings.map(w => `${w.name}: ${w.detail}`),
  }

  const reportPath = `${target}.qa.json`
  writeFileSync(reportPath, JSON.stringify(report, null, 2))
  return { reportPath, report }
}
