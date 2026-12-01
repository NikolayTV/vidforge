import { execFileSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { loadProductConfig, loadScriptYaml } from './config.mjs'
import { DEFAULT_FPS, escapeHtml, fgrid, toFrames } from './fgrid.mjs'
import { ensureBuiltinSfx, measureAudioLevels } from './sfx.mjs'
import { buildWebVtt, chunkWordsToCues } from './timestamps.mjs'

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')

export const LAYOUTS = {
  // docs-16x9 ships with selectable WebVTT <track> subtitles in Help Center players,
  // so captions and step badges default to off for a clean Screen-Studio look.
  'docs-16x9': { width: 1920, height: 1080, maxCaptionWords: 9, maxCaptionChars: 54, defaultBurnCaptions: false, defaultShowStepPill: false },
  'social-9x16': { width: 1080, height: 1920, maxCaptionWords: 4, maxCaptionChars: 24, defaultBurnCaptions: true, defaultShowStepPill: true },
  'raw-16x9': { width: 1920, height: 1080, maxCaptionWords: 9, maxCaptionChars: 54, defaultBurnCaptions: true, defaultShowStepPill: false },
}

const POST_VOICE_PAD_S = 0.38
const MIN_STEP_S = 1.0

export function findLocalGsap() {
  const candidates = [
    join(repoRoot, 'node_modules', 'gsap', 'dist', 'gsap.min.js'),
    join(repoRoot, 'node_modules', 'hyperframes', 'node_modules', 'gsap', 'dist', 'gsap.min.js'),
  ]
  return candidates.find(p => existsSync(p)) || null
}

// Determine whether any interaction bounding box in a step sits in the bottom 30% of the viewport.
// If so, flip captions to the top edge so they never cover active inputs or buttons.
export function computeCaptionPosition(stepEvents, viewportHeight) {
  if (!stepEvents?.length || !viewportHeight) return { position: 'bottom', flipped: false, maxBottomRatio: 0 }
  let maxBottomRatio = 0
  for (const ev of stepEvents) {
    if (!ev.bbox) continue
    const bottomRatio = (ev.bbox.y + ev.bbox.height) / viewportHeight
    if (bottomRatio > maxBottomRatio) maxBottomRatio = bottomRatio
  }
  const flipped = maxBottomRatio > 0.7
  return {
    position: flipped ? 'top' : 'bottom',
    flipped,
    maxBottomRatio: Number(maxBottomRatio.toFixed(3)),
  }
}

// Compute frame-exact retimed schedule aligning raw capture steps with target language audio durations.
export function computeSchedule(timeline, audioManifest, fps = DEFAULT_FPS) {
  const steps = []
  let outCursorFrames = 0

  for (let i = 0; i < timeline.steps.length; i++) {
    const rawStep = timeline.steps[i]
    const audioStep = audioManifest?.steps?.[rawStep.id] || null
    const rawFrames = Math.max(1, rawStep.endFrame - rawStep.startFrame)
    const rawDuration = fgrid(rawFrames, fps)
    const audioDuration = audioStep?.duration ? Number(audioStep.duration) : 0
    const minFrames = toFrames(Math.max(MIN_STEP_S, audioDuration > 0 ? audioDuration + POST_VOICE_PAD_S : 0), fps)
    const outFrames = Math.max(rawFrames, minFrames)
    const holdFrames = Math.max(0, outFrames - rawFrames)

    const outStartFrame = outCursorFrames
    const outEndFrame = outCursorFrames + outFrames
    outCursorFrames = outEndFrame

    const rawEvents = (timeline.events || []).filter(ev => ev.stepId === rawStep.id)
    const mappedEvents = rawEvents.map(ev => {
      const relFrames = Math.max(0, Math.min(rawFrames - 1, (ev.frame ?? toFrames(ev.at, fps)) - rawStep.startFrame))
      const outFrame = outStartFrame + relFrames
      return {
        ...ev,
        outFrame,
        outAt: fgrid(outFrame, fps),
      }
    })

    const safeZone = computeCaptionPosition(mappedEvents, timeline.viewport?.height || 810)

    steps.push({
      index: i,
      id: rawStep.id,
      label: rawStep.label,
      rawStartFrame: rawStep.startFrame,
      rawEndFrame: rawStep.endFrame,
      rawStart: fgrid(rawStep.startFrame, fps),
      rawEnd: fgrid(rawStep.endFrame, fps),
      rawDuration,
      outStartFrame,
      outEndFrame,
      outStart: fgrid(outStartFrame, fps),
      outEnd: fgrid(outEndFrame, fps),
      outDuration: fgrid(outFrames, fps),
      holdFrames,
      holdDuration: fgrid(holdFrames, fps),
      audio: audioStep,
      events: mappedEvents,
      captionPosition: safeZone.position,
      captionAutoFlipped: safeZone.flipped,
      maxBboxBottomRatio: safeZone.maxBottomRatio,
    })
  }

  return {
    fps,
    totalFrames: outCursorFrames,
    totalDuration: fgrid(outCursorFrames, fps),
    steps,
  }
}

// Assemble one continuous frame-exact plate.mp4 via ffmpeg so HyperFrames only seeks ONE <video>.
function buildRetimedPlate(timeline, schedule, outPlatePath) {
  const fps = schedule.fps
  const needsRetiming = schedule.steps.some(s => s.holdFrames > 0)

  if (!needsRetiming) {
    // Copy raw video cleanly with exact frame count and held safety tail
    execFileSync('ffmpeg', [
      '-y', '-loglevel', 'error',
      '-i', timeline.rawVideo,
      '-vf', `fps=${fps},tpad=stop_mode=clone:stop_duration=0.6`,
      '-t', fgrid(schedule.totalFrames + Math.round(fps * 0.5), fps).toFixed(6),
      '-c:v', 'libx264', '-preset', 'medium', '-crf', '14', '-pix_fmt', 'yuv420p',
      '-r', String(fps), '-g', String(fps), '-keyint_min', String(fps),
      '-an', '-movflags', '+faststart',
      outPlatePath,
    ])
    return
  }

  const filterParts = []
  const concatInputs = []
  for (let i = 0; i < schedule.steps.length; i++) {
    const s = schedule.steps[i]
    const trimEnd = fgrid(s.rawEndFrame, fps).toFixed(6)
    const trimStart = fgrid(s.rawStartFrame, fps).toFixed(6)
    const padSec = s.holdFrames > 0 ? fgrid(s.holdFrames, fps).toFixed(6) : '0'
    const padFilter = s.holdFrames > 0 ? `,tpad=stop_mode=clone:stop_duration=${padSec}` : ''
    const durSec = fgrid(s.outEndFrame - s.outStartFrame, fps).toFixed(6)
    filterParts.push(
      `[0:v]trim=start=${trimStart}:end=${trimEnd},setpts=PTS-STARTPTS${padFilter},trim=duration=${durSec},setpts=PTS-STARTPTS[v${i}]`
    )
    concatInputs.push(`[v${i}]`)
  }
  filterParts.push(`${concatInputs.join('')}concat=n=${schedule.steps.length}:v=1:a=0,fps=${fps},tpad=stop_mode=clone:stop_duration=0.5[vout]`)

  execFileSync('ffmpeg', [
    '-y', '-loglevel', 'error',
    '-i', timeline.rawVideo,
    '-filter_complex', filterParts.join(';'),
    '-map', '[vout]',
    '-c:v', 'libx264', '-preset', 'medium', '-crf', '14', '-pix_fmt', 'yuv420p',
    '-r', String(fps), '-g', String(fps), '-keyint_min', String(fps),
    '-an', '-movflags', '+faststart',
    outPlatePath,
  ])
}

// Mix frame-exact voice bus + optional SFX (relative to voice level) + optional ducked background music.
function buildAudioMix(schedule, effects, outMixPath, outVoiceOnlyPath) {
  const totalDur = Math.max(0.5, schedule.totalDuration)
  const voiceSteps = schedule.steps.filter(s => s.audio?.wav && existsSync(s.audio.wav))

  // Build voice bus first so we can measure its level and drive music sidechain ducking cleanly.
  if (!voiceSteps.length) {
    execFileSync('ffmpeg', [
      '-y', '-loglevel', 'error',
      '-f', 'lavfi', '-i', `anullsrc=channel_layout=stereo:sample_rate=48000:d=${totalDur.toFixed(6)}`,
      '-ac', '2', '-ar', '48000', '-c:a', 'pcm_s16le',
      outVoiceOnlyPath,
    ])
  } else {
    const inputs = ['-f', 'lavfi', '-i', `anullsrc=channel_layout=stereo:sample_rate=48000:d=${totalDur.toFixed(6)}`]
    const filters = []
    const mixLabels = ['[0:a]']
    voiceSteps.forEach((s, idx) => {
      inputs.push('-i', s.audio.wav)
      const delayMs = Math.round(s.outStart * 1000)
      filters.push(`[${idx + 1}:a]aresample=48000,adelay=${delayMs}|${delayMs},apad=whole_dur=${totalDur.toFixed(6)}[v${idx}]`)
      mixLabels.push(`[v${idx}]`)
    })
    filters.push(
      `${mixLabels.join('')}amix=inputs=${mixLabels.length}:duration=first:normalize=0,alimiter=limit=0.95[vbus]`
    )
    execFileSync('ffmpeg', [
      '-y', '-loglevel', 'error',
      ...inputs,
      '-filter_complex', filters.join(';'),
      '-map', '[vbus]',
      '-t', totalDur.toFixed(6),
      '-ac', '2', '-ar', '48000', '-c:a', 'pcm_s16le',
      outVoiceOnlyPath,
    ])
  }

  const sfxEnabled = Boolean(effects?.sfx?.enabled)
  const musicFile = effects?.music?.enabled && effects?.music?.file ? resolve(effects.music.file) : null
  const musicEnabled = Boolean(musicFile && existsSync(musicFile))

  if (!sfxEnabled && !musicEnabled) {
    copyFileSync(outVoiceOnlyPath, outMixPath)
    return { hasVoice: voiceSteps.length > 0, sfxCount: 0, musicUsed: false }
  }

  const voiceStats = measureAudioLevels(outVoiceOnlyPath)
  const voiceRefDb = Number.isFinite(voiceStats.maxDb) && voiceStats.maxDb > -40 ? voiceStats.maxDb : -6
  const inputs = ['-i', outVoiceOnlyPath]
  const filters = []
  const finalStreams = ['[voice_out]']

  if (musicEnabled) {
    filters.push('[0:a]asplit=2[voice_out][voice_sc]')
  } else {
    filters.push('[0:a]acopy[voice_out]')
  }

  let inputIndex = 1
  let sfxCount = 0

  if (sfxEnabled) {
    const builtin = ensureBuiltinSfx()
    const clickEvents = schedule.steps.flatMap(s => s.events.filter(e => e.type === 'click'))
    const stepEvents = effects.sfx.stepChimes ? schedule.steps.slice(1) : []
    const clickTargetDb = voiceRefDb + Number(effects.sfx.clickRelDb ?? -16)
    const stepTargetDb = voiceRefDb + Number(effects.sfx.stepRelDb ?? -22)

    const sfxMixLabels = []
    for (const ev of clickEvents) {
      const idx = inputIndex++
      inputs.push('-i', builtin.click)
      const delayMs = Math.round(ev.outAt * 1000)
      filters.push(`[${idx}:a]volume=${clickTargetDb.toFixed(1)}dB,adelay=${delayMs}|${delayMs}[sfx${sfxCount}]`)
      sfxMixLabels.push(`[sfx${sfxCount}]`)
      sfxCount++
    }
    for (const st of stepEvents) {
      const idx = inputIndex++
      inputs.push('-i', builtin.step)
      const delayMs = Math.round(st.outStart * 1000)
      filters.push(`[${idx}:a]volume=${stepTargetDb.toFixed(1)}dB,adelay=${delayMs}|${delayMs}[sfx${sfxCount}]`)
      sfxMixLabels.push(`[sfx${sfxCount}]`)
      sfxCount++
    }
    if (sfxMixLabels.length) {
      filters.push(`${sfxMixLabels.join('')}amix=inputs=${sfxMixLabels.length}:duration=longest:normalize=0,apad=whole_dur=${totalDur.toFixed(6)}[sfx_bus]`)
      finalStreams.push('[sfx_bus]')
    }
  }

  if (musicEnabled) {
    const musicIdx = inputIndex++
    inputs.push('-stream_loop', '-1', '-i', musicFile)
    const baseDb = Number(effects.music.baseDb ?? -22)
    const fadeOut = Math.min(Number(effects.music.fadeOutS ?? 0.8), Math.max(0.2, totalDur * 0.25))
    const fadeStart = Math.max(0, totalDur - fadeOut)
    // Sidechain ducking keyed by voice bus: dips cleanly under speech and lifts gently in pauses.
    filters.push(
      `[${musicIdx}:a]aresample=48000,atrim=0:${totalDur.toFixed(6)},volume=${baseDb.toFixed(1)}dB,afade=t=in:st=0:d=0.4,afade=t=out:st=${fadeStart.toFixed(3)}:d=${fadeOut.toFixed(3)}[music_raw]`
    )
    filters.push(
      '[music_raw][voice_sc]sidechaincompress=threshold=0.02:ratio=6:attack=35:release=320:makeup=1[music_ducked]'
    )
    finalStreams.push('[music_ducked]')
  }

  filters.push(
    `${finalStreams.join('')}amix=inputs=${finalStreams.length}:duration=first:normalize=0,alimiter=limit=0.95[mix_out]`
  )

  execFileSync('ffmpeg', [
    '-y', '-loglevel', 'error',
    ...inputs,
    '-filter_complex', filters.join(';'),
    '-map', '[mix_out]',
    '-t', totalDur.toFixed(6),
    '-ac', '2', '-ar', '48000', '-c:a', 'pcm_s16le',
    outMixPath,
  ])

  return { hasVoice: voiceSteps.length > 0, sfxCount, musicUsed: musicEnabled }
}

const LEGACY_CAMERA_DUR_S = 0.72
const LEGACY_CAMERA_LEAD_S = LEGACY_CAMERA_DUR_S * 0.45
const MIN_CAMERA_DUR_S = 0.2

// Compute smooth cinematic camera keyframes (scale + pan percentage) and cursor keyframes from events.
// Avoids yo-yo zoom-out between consecutive steps inside the same modal/area; only zooms out on
// explicit zoom_out events or gently at the end of the final step.
export function computeMotionKeyframes(schedule, timeline, layoutName) {
  const vw = timeline.viewport?.width || 1440
  const vh = timeline.viewport?.height || 810
  const isVertical = layoutName === 'social-9x16'
  const isRaw = layoutName === 'raw-16x9'
  const isMobileCapture = timeline.viewportMode === 'mobile'

  const baseScale = 1.0
  const focusScale = isRaw ? 1.0 : isVertical ? (isMobileCapture ? 1.10 : 1.0) : 1.15

  const camera = [{ at: 0, start: 0, dur: 0, scale: baseScale, ox: 50, oy: 50 }]
  const cursor = []
  const round3 = v => Number(v.toFixed(3))

  const pushCamera = (at, scale, ox, oy, start = Math.max(0, at - LEGACY_CAMERA_LEAD_S), end = start + LEGACY_CAMERA_DUR_S) => {
    const prev = camera.at(-1)
    const dist = Math.hypot(ox - prev.ox, oy - prev.oy)
    if (Math.abs(scale - prev.scale) < 0.01 && dist < 6 && at - prev.at < 0.45) {
      return
    }
    // cameraAt lerps from the previous keyframe's target, so a pan may not start before that one has landed.
    const clampedStart = Math.max(0, start, prev.start + prev.dur)
    const dur = Math.max(MIN_CAMERA_DUR_S, end - clampedStart)
    camera.push({ at, start: round3(clampedStart), dur: round3(dur), scale, ox, oy })
  }

  const cursorMove = (ev, px, py) => {
    const prev = cursor.at(-1)
    if (Number.isFinite(ev.travelMs) && ev.travelMs > 0) {
      const floor = prev ? prev.at : 0
      const moveEnd = Math.max(floor, ev.outAt - (ev.hoverMs || 0) / 1000)
      const moveStart = Math.max(floor, moveEnd - ev.travelMs / 1000)
      return { moveStart: round3(moveStart), moveEnd: round3(moveEnd) }
    }
    if (!prev) return { moveStart: ev.outAt, moveEnd: ev.outAt }
    const distNorm = Math.hypot(px - prev.xPct, py - prev.yPct) / 100
    const idealDur = Math.min(0.68, Math.max(0.28, 0.28 + distNorm * 0.55))
    const moveDur = Math.min(idealDur, Math.max(0.16, ev.outAt - prev.at - 0.04))
    return { moveStart: round3(Math.max(0, ev.outAt - moveDur)), moveEnd: ev.outAt }
  }

  for (const step of schedule.steps) {
    if (step.id === 'intro') continue
    if (!step.events.length) continue

    for (const ev of step.events) {
      if (ev.type === 'zoom_out') {
        if (!isRaw && !isVertical) {
          pushCamera(Math.max(0, Number((ev.outAt - 0.1).toFixed(3))), baseScale, 50, 50)
        }
        continue
      }

      const px = Number(((ev.x / vw) * 100).toFixed(2))
      const py = Number(((ev.y / vh) * 100).toFixed(2))
      const move = cursorMove(ev, px, py)
      const paced = Number.isFinite(ev.travelMs) && ev.travelMs > 0
      cursor.push({
        ...ev,
        at: ev.outAt,
        xPct: px,
        yPct: py,
        stepId: step.id,
        ...move,
      })
      if (!isRaw) {
        if (paced) {
          pushCamera(move.moveEnd, focusScale, px, py, move.moveStart, move.moveEnd)
        } else {
          pushCamera(Math.max(0, round3(ev.outAt - 0.25)), focusScale, px, py)
        }
      }
    }
  }

  // Graceful settle-out to full-screen overview right at the very end of the video.
  if (!isRaw && !isVertical && schedule.totalDuration > 4 && camera.length > 1) {
    const lastCam = camera.at(-1)
    if (lastCam.scale > baseScale + 0.01) {
      const settleAt = Number(Math.max(lastCam.at + 0.6, schedule.totalDuration - 0.85).toFixed(3))
      if (settleAt < schedule.totalDuration - 0.15) {
        pushCamera(settleAt, baseScale, 50, 50)
      }
    }
  }

  return { camera, cursor }
}

export function buildAllCues(schedule, layoutName) {
  const spec = LAYOUTS[layoutName] || LAYOUTS['docs-16x9']
  const allCues = []
  for (const step of schedule.steps) {
    const words = step.audio?.words || []
    if (!words.length) continue
    const localCues = chunkWordsToCues(words, {
      maxWords: spec.maxCaptionWords,
      maxChars: spec.maxCaptionChars,
    })
    for (const c of localCues) {
      allCues.push({
        stepId: step.id,
        position: step.captionPosition,
        start: Number((step.outStart + c.start).toFixed(3)),
        end: Number(Math.min(step.outEnd - 0.05, step.outStart + c.end).toFixed(3)),
        text: c.text,
        words: c.words.map(w => ({
          word: w.word,
          start: Number((step.outStart + w.start).toFixed(3)),
          end: Number((step.outStart + w.end).toFixed(3)),
        })),
      })
    }
  }
  return allCues
}

export function generateHyperFramesHtml({
  layoutName,
  schedule,
  timeline,
  cues,
  motion,
  brand,
  title,
  subtitle,
  stepLabel,
  burnCaptions = true,
  gsapSrc = './gsap.min.js',
  hasAudio = true,
}) {
  const spec = LAYOUTS[layoutName] || LAYOUTS['docs-16x9']
  const durStr = String(fgrid(schedule.totalFrames, schedule.fps))
  const isVertical = layoutName === 'social-9x16'
  const isRaw = layoutName === 'raw-16x9'

  const stepMeta = schedule.steps.map((s, idx) => ({
    index: idx + 1,
    total: schedule.steps.length,
    id: s.id,
    start: s.outStart,
    end: s.outEnd,
  }))

  // Render cue DOM elements; GSAP uses explicit fromTo() on every transition (no bare .to()/.set()).
  const cueHtml = burnCaptions
    ? cues
        .map((cue, idx) => {
          const posClass = isVertical ? 'caption-vertical' : cue.position === 'top' ? 'caption-top' : 'caption-bottom'
          const wordSpans = cue.words
            .map((w, wi) => `<span class="cw" id="cw-${idx}-${wi}">${escapeHtml(w.word)}</span>`)
            .join(' ')
          return `<div class="caption-pill ${posClass}" id="cue-${idx}">${wordSpans}</div>`
        })
        .join('\n      ')
    : ''

  const showStepPill = Boolean(spec.defaultShowStepPill)
  const hasIntroCard = !isRaw && !isVertical && schedule.steps[0]?.id === 'intro'
  const introEnd = hasIntroCard ? Number(schedule.steps[0].outEnd || 0) : 0
  const totalWholeSec = Math.max(1, Math.round(schedule.totalDuration || 0))
  const durLabel = `${Math.floor(totalWholeSec / 60)}:${String(totalWholeSec % 60).padStart(2, '0')}`
  const introCardHtml = hasIntroCard
    ? `<div id="intro-card">
      <div class="intro-inner">
        <div class="intro-top">
          <span class="intro-brand"><span class="intro-dot"></span>${escapeHtml(brand.logoText || brand.name)}</span>
          <span class="intro-dur">${escapeHtml(durLabel)}</span>
        </div>
        <div class="intro-title">${escapeHtml(title || brand.name)}</div>
        ${subtitle ? `<div class="intro-sub">${escapeHtml(subtitle)}</div>` : ''}
        <div class="intro-bar"></div>
      </div>
    </div>`
    : ''

  const stepBadgeHtml = showStepPill
    ? schedule.steps
        .map(
          (s, idx) =>
            `<div class="step-pill" id="step-pill-${idx}">${escapeHtml(stepLabel)} ${idx + 1} / ${schedule.steps.length}</div>`
        )
        .join('\n      ')
    : ''

  // Exact 16:9 stage shell for docs-16x9 (1792x1008) eliminates object-fit pillarboxing
  // so vector cursor coordinates stay pixel-exact even at the extreme screen edges.
  const shellW = isRaw ? spec.width : isVertical ? spec.width - 88 : 1792
  const shellH = isRaw ? spec.height : isVertical ? 960 : 1008
  const rawAspect = (timeline.viewport?.width || 1440) / (timeline.viewport?.height || 810)
  // For vertical 9:16 over landscape desktop capture, keep full height and exact aspect width
  // so camera pans smoothly horizontally without double-zooming/clipping UI modals.
  const mediaH = shellH
  const mediaW = isVertical && timeline.viewportMode !== 'mobile'
    ? Math.round(shellH * rawAspect)
    : shellW

  const payloadJson = JSON.stringify({
    duration: schedule.totalDuration,
    fps: schedule.fps,
    isVertical,
    isRaw,
    burnCaptions,
    showStepPill,
    hasIntroCard,
    introEnd,
    shellW,
    shellH,
    mediaW,
    mediaH,
    accentHighlight: brand.accent === '#0f172a' ? '#38bdf8' : '#fde047',
    steps: stepMeta,
    camera: motion.camera,
    cursor: motion.cursor,
    cues: burnCaptions ? cues : [],
  })

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=${spec.width}, height=${spec.height}, initial-scale=1.0" />
  <title>${escapeHtml(title || brand.name)}</title>
  <style>
    * { box-sizing: border-box; margin: 0; padding: 0; }
    html, body {
      width: ${spec.width}px;
      height: ${spec.height}px;
      overflow: hidden;
      background: ${isRaw ? '#000000' : brand.bgStart};
      font-family: ${brand.fontFamily};
      -webkit-font-smoothing: antialiased;
    }
    #root {
      position: relative;
      width: ${spec.width}px;
      height: ${spec.height}px;
      overflow: hidden;
    }
    .canvas-bg {
      position: absolute;
      inset: 0;
      background: ${
        isRaw
          ? '#000000'
          : `radial-gradient(circle at 18% 15%, ${brand.accent}33 0%, transparent 45%), linear-gradient(145deg, ${brand.bgStart} 0%, ${brand.bgEnd} 100%)`
      };
    }
    .header {
      position: absolute;
      top: ${isVertical ? '105px' : '22px'};
      left: ${isVertical ? '64px' : '56px'};
      right: ${isVertical ? '64px' : '56px'};
      display: ${isVertical ? 'flex' : 'none'};
      flex-direction: column;
      gap: 14px;
      z-index: 20;
    }
    .brand-tag {
      display: inline-flex;
      align-items: center;
      gap: 10px;
      align-self: flex-start;
      background: ${brand.accent};
      color: ${brand.onAccent};
      font-weight: 700;
      font-size: 24px;
      letter-spacing: 0.02em;
      padding: 8px 18px;
      border-radius: 999px;
    }
    .header-title {
      color: #ffffff;
      font-size: 54px;
      font-weight: 800;
      line-height: 1.12;
      letter-spacing: -0.02em;
      text-shadow: 0 4px 20px rgba(0,0,0,0.35);
    }
    .header-sub {
      color: rgba(255,255,255,0.78);
      font-size: 28px;
      font-weight: 500;
      line-height: 1.3;
    }
    .stage-shell {
      position: absolute;
      ${
        isRaw
          ? 'inset: 0; border-radius: 0; box-shadow: none;'
          : isVertical
            ? 'left: 44px; right: 44px; top: 400px; height: 960px; border-radius: 28px; box-shadow: 0 36px 90px rgba(0,0,0,0.55), 0 0 0 1px rgba(255,255,255,0.14);'
            : 'left: 64px; top: 28px; width: 1792px; height: 1008px; border-radius: 20px; box-shadow: 0 28px 80px rgba(0,0,0,0.48), 0 0 0 1px rgba(255,255,255,0.12);'
      }
      overflow: hidden;
      background: #0b1020;
      z-index: 10;
    }
    .camera-rig {
      position: absolute;
      left: 0;
      top: 0;
      width: ${mediaW}px;
      height: ${mediaH}px;
      transform-origin: 0 0;
      will-change: transform;
    }
    #plate {
      position: absolute;
      inset: 0;
      width: 100%;
      height: 100%;
      object-fit: contain;
      display: block;
    }
    #cursor-wrap {
      position: absolute;
      left: 0;
      top: 0;
      width: 40px;
      height: 40px;
      margin-left: -7px;
      margin-top: -4px;
      transform-origin: 7px 4px;
      pointer-events: none;
      opacity: 0;
      z-index: 30;
      filter: drop-shadow(0 6px 10px rgba(0,0,0,0.42));
    }
    #click-ring {
      position: absolute;
      left: 0;
      top: 0;
      width: 56px;
      height: 56px;
      margin-left: -28px;
      margin-top: -28px;
      border-radius: 999px;
      border: 4px solid ${brand.accent};
      background: ${brand.accent}33;
      opacity: 0;
      pointer-events: none;
      z-index: 25;
    }
    .step-pill {
      position: absolute;
      top: ${isVertical ? '105px' : '64px'};
      ${isVertical ? 'right: 64px;' : 'left: 72px;'}
      padding: 8px 16px;
      border-radius: 999px;
      background: rgba(15, 23, 42, 0.84);
      border: 1px solid rgba(255, 255, 255, 0.16);
      color: #ffffff;
      font-size: ${isVertical ? '24px' : '20px'};
      font-weight: 700;
      opacity: 0;
      visibility: hidden;
      z-index: 40;
      backdrop-filter: blur(8px);
    }
    .progress-track {
      position: absolute;
      left: ${isRaw ? '0' : '64px'};
      right: ${isRaw ? '0' : '64px'};
      bottom: ${isRaw ? '0' : '14px'};
      height: 4px;
      border-radius: 999px;
      background: rgba(255,255,255,0.14);
      overflow: hidden;
      z-index: 45;
      display: ${isRaw ? 'none' : 'block'};
    }
    #intro-card {
      position: absolute;
      inset: 0;
      display: flex;
      align-items: center;
      justify-content: center;
      background: radial-gradient(circle at 22% 20%, ${brand.accent}42 0%, transparent 52%), linear-gradient(145deg, rgba(15, 16, 36, 0.90) 0%, rgba(31, 22, 69, 0.86) 100%);
      backdrop-filter: blur(18px);
      z-index: 35;
      will-change: opacity, transform;
    }
    .intro-inner {
      width: 100%;
      max-width: 1320px;
      padding: 64px 96px;
      display: flex;
      flex-direction: column;
      align-items: flex-start;
    }
    .intro-top {
      display: flex;
      align-items: center;
      gap: 16px;
      margin-bottom: 32px;
    }
    .intro-brand {
      display: inline-flex;
      align-items: center;
      gap: 12px;
      padding: 10px 22px;
      border-radius: 999px;
      background: rgba(255, 255, 255, 0.10);
      border: 1px solid rgba(255, 255, 255, 0.18);
      color: #ffffff;
      font-size: 24px;
      font-weight: 700;
      letter-spacing: 0.01em;
    }
    .intro-dot {
      width: 12px;
      height: 12px;
      border-radius: 999px;
      background: ${brand.accent};
      box-shadow: 0 0 14px ${brand.accent};
    }
    .intro-dur {
      padding: 10px 18px;
      border-radius: 999px;
      background: rgba(255, 255, 255, 0.07);
      border: 1px solid rgba(255, 255, 255, 0.12);
      color: rgba(255, 255, 255, 0.82);
      font-size: 22px;
      font-weight: 600;
      font-variant-numeric: tabular-nums;
    }
    .intro-title {
      color: #ffffff;
      font-size: 74px;
      font-weight: 800;
      line-height: 1.12;
      letter-spacing: -0.025em;
      text-shadow: 0 8px 32px rgba(0, 0, 0, 0.35);
      max-width: 1120px;
    }
    .intro-sub {
      margin-top: 24px;
      color: rgba(255, 255, 255, 0.84);
      font-size: 32px;
      font-weight: 500;
      line-height: 1.38;
      max-width: 1040px;
    }
    .intro-bar {
      margin-top: 38px;
      width: 92px;
      height: 6px;
      border-radius: 999px;
      background: ${brand.accent};
    }
    #progress-fill {
      width: 100%;
      height: 100%;
      background: ${brand.accent};
      transform-origin: left center;
      transform: scaleX(0);
    }
    .caption-pill {
      position: absolute;
      left: 50%;
      transform: translateX(-50%);
      max-width: ${isVertical ? '920px' : '1420px'};
      padding: ${isVertical ? '20px 30px' : '14px 28px'};
      border-radius: 16px;
      background: ${brand.captionBg};
      border: 1px solid rgba(255,255,255,0.14);
      color: ${brand.captionText};
      font-size: ${isVertical ? '46px' : '34px'};
      font-weight: 700;
      line-height: 1.28;
      text-align: center;
      opacity: 0;
      visibility: hidden;
      z-index: 50;
      box-shadow: 0 14px 36px rgba(0,0,0,0.45);
    }
    .caption-bottom { bottom: ${isRaw ? '44px' : '72px'}; }
    .caption-top { top: ${isRaw ? '36px' : '64px'}; }
    .caption-vertical { bottom: 260px; }
    .cw {
      display: inline-block;
      margin: 0 4px;
      color: rgba(255,255,255,0.88);
    }
  </style>
</head>
<body>
  <div id="root" data-composition-id="root" data-width="${spec.width}" data-height="${spec.height}" data-fps="${schedule.fps}" data-start="0" data-duration="${durStr}">
    <div class="canvas-bg"></div>

    <div class="header">
      <div class="brand-tag">${escapeHtml(brand.logoText || brand.name)}</div>
      <div class="header-title">${escapeHtml(title || brand.name)}</div>
      ${subtitle ? `<div class="header-sub">${escapeHtml(subtitle)}</div>` : ''}
    </div>

    <div class="stage-shell" id="stage-shell">
      <div class="camera-rig" id="camera-rig">
        <video id="plate" src="./plate.mp4" data-start="0" data-duration="${durStr}" muted playsinline></video>
        <div id="click-ring"></div>
        <div id="cursor-wrap">
          <svg width="40" height="40" viewBox="0 0 28 28" fill="none" xmlns="http://www.w3.org/2000/svg">
            <path d="M5 3L22 14.2L14.2 15.8L10.8 23.5L5 3Z" fill="#ffffff" stroke="#0f172a" stroke-width="2.2" stroke-linejoin="round" />
          </svg>
        </div>
      </div>
    </div>

    ${introCardHtml}
    ${stepBadgeHtml}
    ${cueHtml}

    <div class="progress-track"><div id="progress-fill"></div></div>
    ${hasAudio ? `<audio id="mix" src="./mix.wav" data-start="0" data-duration="${durStr}" data-volume="1"></audio>` : ''}
  </div>

  <script src="${gsapSrc}"></script>
  <script>
    (function () {
      const DATA = ${payloadJson};
      const rig = document.getElementById('camera-rig');
      const cursorEl = document.getElementById('cursor-wrap');
      const ringEl = document.getElementById('click-ring');
      const progressFill = document.getElementById('progress-fill');
      const introEl = document.getElementById('intro-card');
      const stepEls = DATA.steps.map((_, i) => document.getElementById('step-pill-' + i));
      const cueEls = DATA.cues.map((c, i) => ({
        el: document.getElementById('cue-' + i),
        words: c.words.map((_, wi) => document.getElementById('cw-' + i + '-' + wi)),
      }));

      const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
      const easeInOut = p => (p < 0.5 ? 4 * p * p * p : 1 - Math.pow(-2 * p + 2, 3) / 2);
      const easeOut = p => 1 - Math.pow(1 - p, 3);
      const lerp = (a, b, p) => a + (b - a) * p;

      function cameraAt(t) {
        if (DATA.isRaw || !DATA.camera.length) {
          return { scale: 1, tx: 0, ty: 0 };
        }
        let scale = DATA.camera[0].scale;
        let ox = DATA.camera[0].ox;
        let oy = DATA.camera[0].oy;
        for (let i = 1; i < DATA.camera.length; i++) {
          const prev = DATA.camera[i - 1];
          const kf = DATA.camera[i];
          if (t < kf.start) break;
          if (t >= kf.start + kf.dur) {
            scale = kf.scale;
            ox = kf.ox;
            oy = kf.oy;
          } else {
            const p = easeInOut(clamp((t - kf.start) / kf.dur, 0, 1));
            scale = lerp(prev.scale, kf.scale, p);
            ox = lerp(prev.ox, kf.ox, p);
            oy = lerp(prev.oy, kf.oy, p);
            break;
          }
        }
        const focusX = (ox / 100) * DATA.mediaW * scale;
        const focusY = (oy / 100) * DATA.mediaH * scale;
        const minTx = Math.min(0, DATA.shellW - DATA.mediaW * scale);
        const minTy = Math.min(0, DATA.shellH - DATA.mediaH * scale);
        const tx = clamp(DATA.shellW * 0.5 - focusX, minTx, 0);
        const ty = clamp(DATA.shellH * 0.5 - focusY, minTy, 0);
        return { scale, tx, ty };
      }

      function cursorAt(t) {
        if (!DATA.cursor.length) return { visible: false, x: 0, y: 0, opacity: 0, press: 1, ring: null };
        const first = DATA.cursor[0];
        const appearAt = Math.max(0, Math.min(first.at - 0.45, first.moveStart));
        if (t < appearAt) return { visible: false, x: 0, y: 0, opacity: 0, press: 1, ring: null };

        let x = (first.xPct / 100) * DATA.mediaW;
        let y = (first.yPct / 100) * DATA.mediaH;
        const opacity = clamp((t - appearAt) / 0.25, 0, 1);

        for (let i = 1; i < DATA.cursor.length; i++) {
          const prev = DATA.cursor[i - 1];
          const ev = DATA.cursor[i];
          const px = (prev.xPct / 100) * DATA.mediaW;
          const py = (prev.yPct / 100) * DATA.mediaH;
          const nx = (ev.xPct / 100) * DATA.mediaW;
          const ny = (ev.yPct / 100) * DATA.mediaH;
          if (t < ev.moveStart) {
            x = px;
            y = py;
            break;
          }
          if (t >= ev.moveEnd) {
            x = nx;
            y = ny;
          } else {
            const p = easeInOut(clamp((t - ev.moveStart) / Math.max(0.001, ev.moveEnd - ev.moveStart), 0, 1));
            x = lerp(px, nx, p);
            y = lerp(py, ny, p);
            break;
          }
        }

        let ring = null;
        let press = 1;
        for (let i = DATA.cursor.length - 1; i >= 0; i--) {
          const ev = DATA.cursor[i];
          if (ev.type === 'click' && t >= ev.at && t <= ev.at + 0.42) {
            const p = easeOut(clamp((t - ev.at) / 0.42, 0, 1));
            ring = {
              x: (ev.xPct / 100) * DATA.mediaW,
              y: (ev.yPct / 100) * DATA.mediaH,
              scale: lerp(0.35, 1.45, p),
              opacity: lerp(0.88, 0, p),
            };
            if (t <= ev.at + 0.16) {
              const dp = (t - ev.at) / 0.16;
              press = dp < 0.45 ? lerp(1, 0.86, dp / 0.45) : lerp(0.86, 1, (dp - 0.45) / 0.55);
            }
            break;
          }
        }
        return { visible: true, x, y, opacity, press, ring };
      }

      // Pure function of timeline time t — 100% immune to out-of-order multi-worker seeks.
      function renderAt(t) {
        if (progressFill && !DATA.isRaw) {
          progressFill.style.transform = 'scaleX(' + clamp(t / Math.max(0.01, DATA.duration), 0, 1).toFixed(4) + ')';
        }

        const cam = cameraAt(t);
        rig.style.transform = 'translate3d(' + cam.tx.toFixed(1) + 'px,' + cam.ty.toFixed(1) + 'px,0) scale(' + cam.scale.toFixed(4) + ')';

        let introOpaque = false;
        if (DATA.hasIntroCard && introEl) {
          const fadeStart = Math.max(0.4, DATA.introEnd - 0.55);
          const fadeEnd = Math.max(fadeStart + 0.1, DATA.introEnd - 0.05);
          if (t <= fadeStart) {
            introEl.style.visibility = 'visible';
            introEl.style.opacity = '1';
            introEl.style.transform = 'scale(1)';
            introOpaque = true;
          } else if (t < fadeEnd) {
            const p = easeInOut(clamp((t - fadeStart) / (fadeEnd - fadeStart), 0, 1));
            introEl.style.visibility = 'visible';
            introEl.style.opacity = (1 - p).toFixed(3);
            introEl.style.transform = 'scale(' + lerp(1, 1.03, p).toFixed(4) + ')';
          } else {
            introEl.style.visibility = 'hidden';
            introEl.style.opacity = '0';
          }
        }

        const cur = cursorAt(t);
        if (cur.visible && !introOpaque) {
          cursorEl.style.opacity = cur.opacity.toFixed(3);
          cursorEl.style.transform = 'translate3d(' + cur.x.toFixed(1) + 'px,' + cur.y.toFixed(1) + 'px,0) scale(' + cur.press.toFixed(3) + ')';
        } else {
          cursorEl.style.opacity = '0';
        }
        if (cur.ring) {
          ringEl.style.opacity = cur.ring.opacity.toFixed(3);
          ringEl.style.transform = 'translate3d(' + cur.ring.x.toFixed(1) + 'px,' + cur.ring.y.toFixed(1) + 'px,0) scale(' + cur.ring.scale.toFixed(3) + ')';
        } else {
          ringEl.style.opacity = '0';
        }

        if (DATA.showStepPill) {
          for (let i = 0; i < DATA.steps.length; i++) {
            const s = DATA.steps[i];
            const el = stepEls[i];
            if (!el) continue;
            const active = t >= s.start && (t < s.end || (i === DATA.steps.length - 1 && t <= s.end + 0.05));
            if (!active) {
              el.style.opacity = '0';
              el.style.visibility = 'hidden';
            } else {
              const fadeIn = clamp((t - s.start) / 0.14, 0, 1);
              const fadeOut = clamp((s.end - t) / 0.12, 0, 1);
              el.style.visibility = 'visible';
              el.style.opacity = Math.min(fadeIn, fadeOut).toFixed(3);
            }
          }
        }

        if (DATA.burnCaptions) {
          for (let i = 0; i < DATA.cues.length; i++) {
            const cue = DATA.cues[i];
            const ref = cueEls[i];
            if (!ref || !ref.el) continue;
            const active = t >= cue.start && t < cue.end;
            if (!active) {
              ref.el.style.opacity = '0';
              ref.el.style.visibility = 'hidden';
            } else {
              const fadeIn = clamp((t - cue.start) / 0.1, 0, 1);
              const fadeOut = clamp((cue.end - t) / 0.08, 0, 1);
              ref.el.style.visibility = 'visible';
              ref.el.style.opacity = Math.min(fadeIn, fadeOut).toFixed(3);
              for (let wi = 0; wi < cue.words.length; wi++) {
                const w = cue.words[wi];
                const wEl = ref.words[wi];
                if (!wEl) continue;
                const speaking = t >= w.start && t <= w.end;
                const spoken = t > w.end;
                wEl.style.color = speaking ? DATA.accentHighlight : spoken ? '#ffffff' : 'rgba(255,255,255,0.82)';
              }
            }
          }
        }
      }

      const clock = { t: 0 };
      const tl = gsap.timeline({ paused: true });
      tl.fromTo(clock, { t: 0 }, { t: DATA.duration, duration: DATA.duration, ease: 'none', onUpdate: () => renderAt(clock.t) }, 0);
      renderAt(0);
      window.__timelines = window.__timelines || {};
      window.__timelines['root'] = tl;
    })();
  </script>
</body>
</html>
`
}

// Build an instant HTML approval sheet (contact sheet of 1 frame per step + bbox + warnings)
// so issues are caught in ~3 seconds BEFORE paying for a full HyperFrames render.
function buildApprovalSheet({ platePath, schedule, timeline, layoutName, lang, warnings, approvalPath }) {
  const framesDir = join(dirname(approvalPath), `approval-frames-${lang}-${layoutName}`)
  mkdirSync(framesDir, { recursive: true })
  const vw = timeline.viewport?.width || 1440
  const vh = timeline.viewport?.height || 810

  const cards = schedule.steps.map((step, idx) => {
    const sampleAt = Math.min(schedule.totalDuration - 0.1, step.outStart + Math.min(0.6, step.outDuration * 0.45))
    const imgFile = join(framesDir, `step-${idx + 1}-${step.id}.png`)
    execFileSync('ffmpeg', [
      '-y', '-loglevel', 'error',
      '-ss', Math.max(0, sampleAt).toFixed(3),
      '-i', platePath,
      '-frames:v', '1',
      imgFile,
    ])
    const dataUrl = `data:image/png;base64,${readFileSync(imgFile).toString('base64')}`
    const boxOverlays = step.events
      .filter(e => e.bbox)
      .map(e => {
        const l = ((e.bbox.x / vw) * 100).toFixed(2)
        const t = ((e.bbox.y / vh) * 100).toFixed(2)
        const w = ((e.bbox.width / vw) * 100).toFixed(2)
        const h = ((e.bbox.height / vh) * 100).toFixed(2)
        return `<div class="bbox" style="left:${l}%;top:${t}%;width:${w}%;height:${h}%" title="${escapeHtml(e.type)}"></div>`
      })
      .join('')

    return `
      <div class="card">
        <div class="card-head">
          <strong>#${idx + 1} ${escapeHtml(step.id)}</strong>
          <span>${step.outStart.toFixed(2)}s – ${step.outEnd.toFixed(2)}s (${step.outDuration.toFixed(2)}s)</span>
          <span class="badge ${step.captionAutoFlipped ? 'warn' : 'ok'}">caption: ${step.captionPosition}${step.captionAutoFlipped ? ' (auto-flipped)' : ''}</span>
          ${step.holdFrames > 0 ? `<span class="badge hold">freeze-hold +${step.holdDuration.toFixed(2)}s</span>` : ''}
        </div>
        <div class="frame-wrap">
          <img src="${dataUrl}" />
          ${boxOverlays}
        </div>
        <p class="narration">${escapeHtml(step.audio?.displayText || '(no narration)')}</p>
      </div>`
  })

  const warnHtml = warnings.length
    ? `<div class="warnings"><h3>Warnings (${warnings.length})</h3><ul>${warnings.map(w => `<li>${escapeHtml(w)}</li>`).join('')}</ul></div>`
    : `<div class="ok-box">0 layout/timing warnings</div>`

  const html = `<!DOCTYPE html>
<html lang="en"><head><meta charset="UTF-8"><title>Approval Sheet — ${escapeHtml(lang)} / ${escapeHtml(layoutName)}</title>
<style>
  body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; background: #0f172a; color: #e2e8f0; margin: 0; padding: 28px; }
  h1 { margin: 0 0 8px; font-size: 24px; }
  .meta { color: #94a3b8; margin-bottom: 18px; }
  .warnings { background: #451a03; border: 1px solid #f59e0b; padding: 14px 18px; border-radius: 12px; margin-bottom: 20px; }
  .ok-box { background: #052e16; border: 1px solid #22c55e; padding: 12px 16px; border-radius: 12px; margin-bottom: 20px; color: #86efac; font-weight: 600; }
  .grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(460px, 1fr)); gap: 20px; }
  .card { background: #1e293b; border-radius: 14px; overflow: hidden; border: 1px solid #334155; }
  .card-head { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; padding: 12px 14px; font-size: 13px; background: #0b1220; }
  .badge { padding: 3px 8px; border-radius: 999px; font-weight: 600; font-size: 11px; }
  .badge.ok { background: #1e3a8a; color: #bfdbfe; }
  .badge.warn { background: #78350f; color: #fde68a; }
  .badge.hold { background: #4c1d95; color: #ddd6fe; }
  .frame-wrap { position: relative; width: 100%; aspect-ratio: 16/9; background: #000; }
  .frame-wrap img { width: 100%; height: 100%; object-fit: contain; display: block; }
  .bbox { position: absolute; border: 3px solid #f43f5e; background: rgba(244,63,94,0.18); border-radius: 4px; pointer-events: none; }
  .narration { padding: 12px 14px; font-size: 14px; line-height: 1.45; color: #f8fafc; margin: 0; }
</style></head>
<body>
  <h1>Approval Sheet: ${escapeHtml(lang)} · ${escapeHtml(layoutName)}</h1>
  <div class="meta">Total duration: ${schedule.totalDuration.toFixed(2)}s (${schedule.totalFrames} frames @ ${schedule.fps}fps) · Steps: ${schedule.steps.length} · Capture: ${escapeHtml(timeline.captureKey)}</div>
  ${warnHtml}
  <div class="grid">${cards.join('\n')}</div>
</body></html>`

  writeFileSync(approvalPath, html)
}

export async function buildComposition(projectDir, opts = {}) {
  const dir = resolve(projectDir)
  const config = await loadProductConfig(dir, opts.configPath)
  const script = loadScriptYaml(dir)
  const lang = opts.lang || 'ru'
  const layoutName = opts.layout || 'docs-16x9'
  if (!LAYOUTS[layoutName]) {
    throw new Error(`Unknown layout "${layoutName}". Supported: ${Object.keys(LAYOUTS).join(', ')}`)
  }

  const buildDir = join(dir, 'build')
  const captureKey = opts.capture || `${lang}-${opts.theme || 'light'}-${opts.viewport || 'desktop'}`
  let timelinePath = join(buildDir, `timeline-${captureKey}.json`)
  if (!existsSync(timelinePath)) {
    // Allow re-voicing an existing capture from another locale (e.g., ru capture with en voiceover)
    const fallback = opts.capture
      ? null
      : ['ru', 'en', 'es'].map(l => join(buildDir, `timeline-${l}-${opts.theme || 'light'}-${opts.viewport || 'desktop'}.json`)).find(p => existsSync(p))
    if (!fallback) {
      throw new Error(`Timeline not found: ${timelinePath}. Run "vidforge record ${projectDir} --lang ${lang}" first.`)
    }
    timelinePath = fallback
  }

  const timeline = JSON.parse(readFileSync(timelinePath, 'utf8'))
  const audioPath = join(buildDir, `audio-${lang}.json`)
  const audioManifest = existsSync(audioPath) ? JSON.parse(readFileSync(audioPath, 'utf8')) : null

  const schedule = computeSchedule(timeline, audioManifest, timeline.fps || DEFAULT_FPS)
  const hfDir = join(buildDir, `hf-${lang}-${layoutName}`)
  mkdirSync(hfDir, { recursive: true })

  const platePath = join(hfDir, 'plate.mp4')
  const voiceOnlyPath = join(buildDir, `voice-bus-${lang}-${layoutName}.wav`)
  const mixPath = join(hfDir, 'mix.wav')

  buildRetimedPlate(timeline, schedule, platePath)

  // Merge effects config: CLI flags override script.yaml, which overrides video.config.mjs.
  const mergedEffects = {
    sfx: {
      ...config.effects.sfx,
      ...(script.effects?.sfx || {}),
      ...(opts.sfx !== undefined ? { enabled: Boolean(opts.sfx) } : {}),
    },
    music: {
      ...config.effects.music,
      ...(script.effects?.music || {}),
      ...(opts.music ? { enabled: true, file: opts.music } : {}),
      ...(opts.noMusic ? { enabled: false } : {}),
    },
  }

  const mixInfo = buildAudioMix(schedule, mergedEffects, mixPath, voiceOnlyPath)
  const cues = buildAllCues(schedule, layoutName)
  const motion = computeMotionKeyframes(schedule, timeline, layoutName)

  const gsapPath = findLocalGsap()
  if (gsapPath) {
    copyFileSync(gsapPath, join(hfDir, 'gsap.min.js'))
  }
  const gsapSrc = gsapPath ? './gsap.min.js' : 'https://cdn.jsdelivr.net/npm/gsap@3/dist/gsap.min.js'

  const langBlock = script.languages?.[lang] || {}
  const title = audioManifest?.title || langBlock.title || script.title || config.brand.name
  const subtitle = audioManifest?.subtitle || langBlock.subtitle || ''
  const stepLabel = audioManifest?.stepLabel || langBlock.stepLabel || (lang === 'ru' ? 'Шаг' : 'Step')
  const burnCaptions = opts.captions !== undefined ? Boolean(opts.captions) : Boolean(LAYOUTS[layoutName].defaultBurnCaptions)

  const html = generateHyperFramesHtml({
    layoutName,
    schedule,
    timeline,
    cues,
    motion,
    brand: config.brand,
    title,
    subtitle,
    stepLabel,
    burnCaptions,
    gsapSrc,
    hasAudio: true,
  })
  writeFileSync(join(hfDir, 'index.html'), html)

  // Write readable WebVTT sidecar subtitles for HTML5 <video><track> (always landscape cue width,
  // independent of choppy 3-word vertical social captions).
  const vttCues = buildAllCues(schedule, 'docs-16x9')
  const vttPath = join(buildDir, `${audioManifest?.slug || script.slug || 'tutorial'}-${lang}.vtt`)
  writeFileSync(vttPath, buildWebVtt(vttCues))

  const warnings = []
  if (!audioManifest) warnings.push(`No audio-${lang}.json found — built silent video.`)
  for (const s of schedule.steps) {
    if (s.holdDuration > 2.5) {
      warnings.push(`Step "${s.id}" holds static end frame for ${s.holdDuration.toFixed(1)}s (audio much longer than raw step). Consider re-recording audio-first.`)
    }
    if (!s.audio?.text) {
      warnings.push(`Step "${s.id}" has no narration text in script.yaml for "${lang}".`)
    }
  }
  if (!gsapPath) warnings.push('Local gsap.min.js not found — using CDN fallback (requires internet during render).')

  const approvalPath = join(buildDir, `approval-${lang}-${layoutName}.html`)
  buildApprovalSheet({ platePath, schedule, timeline, layoutName, lang, warnings, approvalPath })

  const plan = {
    version: 1,
    slug: audioManifest?.slug || script.slug || 'tutorial',
    lang,
    layout: layoutName,
    width: LAYOUTS[layoutName].width,
    height: LAYOUTS[layoutName].height,
    fps: schedule.fps,
    totalFrames: schedule.totalFrames,
    totalDuration: schedule.totalDuration,
    captureKey: timeline.captureKey,
    hfDir,
    platePath,
    mixPath,
    vttPath,
    approvalPath,
    burnCaptions,
    mixInfo,
    effects: mergedEffects,
    warnings,
    steps: schedule.steps.map(s => ({
      id: s.id,
      outStart: s.outStart,
      outEnd: s.outEnd,
      outDuration: s.outDuration,
      holdDuration: s.holdDuration,
      captionPosition: s.captionPosition,
      captionAutoFlipped: s.captionAutoFlipped,
      maxBboxBottomRatio: s.maxBboxBottomRatio,
    })),
  }

  const planPath = join(buildDir, `plan-${lang}-${layoutName}.json`)
  writeFileSync(planPath, JSON.stringify(plan, null, 2))

  return { hfDir, planPath, approvalPath, vttPath, plan }
}
