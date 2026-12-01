import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { chromium } from 'playwright-core'

import { loadProductConfig } from './config.mjs'
import { DEFAULT_FPS, fgrid, toFrames } from './fgrid.mjs'
import { normalizePace, pacedMs, travelMs } from './pacing.mjs'

const CUT_KEEPS_MS = 350
const POST_AUDIO_PAD_MS = 380
const MIN_STEP_MS = 1200

function jpegSize(data) {
  for (let i = 2; i + 9 < data.length;) {
    const marker = data[i + 1]
    if (marker >= 0xc0 && marker <= 0xc2) {
      return `${data.readUInt16BE(i + 7)}x${data.readUInt16BE(i + 5)}`
    }
    i += 2 + data.readUInt16BE(i + 2)
  }
  return null
}

export function compressTimeline(frames, steps, events, cuts, startedAt, endedAt, fps) {
  const removed = cuts
    .map(c => ({ from: Math.max(c.from, startedAt), to: c.to }))
    .filter(c => c.to > c.from)
    .sort((a, b) => a.from - b.from)

  const toVideoMs = t => {
    let shift = 0
    for (const c of removed) {
      if (c.from < t) shift += Math.min(t, c.to) - c.from
    }
    return Math.max(0, t - startedAt - shift)
  }

  const kept = []
  const lastInCut = new Map()
  for (const frame of frames) {
    const cut = removed.find(c => frame.timestamp >= c.from && frame.timestamp < c.to)
    if (cut) lastInCut.set(cut, frame)
    else kept.push(frame)
  }
  for (const [cut, frame] of lastInCut) {
    kept.push({ ...frame, timestamp: cut.to })
  }
  kept.sort((a, b) => a.timestamp - b.timestamp)

  const endMs = toVideoMs(endedAt)
  const totalFrames = Math.max(1, toFrames(endMs / 1000, fps))

  const mappedSteps = steps.map((s, idx) => {
    const startSec = toVideoMs(s.startedAt) / 1000
    const rawEnd = s.endedAt ?? steps[idx + 1]?.startedAt ?? endedAt
    const endSec = Math.max(startSec + 0.1, toVideoMs(rawEnd) / 1000)
    const startFrame = toFrames(startSec, fps)
    const endFrame = Math.max(startFrame + 1, toFrames(endSec, fps))
    return {
      id: s.id,
      label: s.label || null,
      start: fgrid(startFrame, fps),
      end: fgrid(endFrame, fps),
      duration: fgrid(endFrame - startFrame, fps),
      startFrame,
      endFrame,
    }
  })

  const mappedEvents = events.map(ev => {
    const atSec = toVideoMs(ev.at) / 1000
    const frame = toFrames(atSec, fps)
    return {
      ...ev,
      at: fgrid(frame, fps),
      frame,
      bbox: ev.bbox || null,
      label: ev.label || null,
    }
  })

  return {
    frames: kept.map(f => ({ file: f.file, atMs: toVideoMs(f.timestamp) })),
    steps: mappedSteps,
    events: mappedEvents,
    endMs,
    duration: fgrid(totalFrames, fps),
    totalFrames,
  }
}

async function measureBox(locator) {
  try {
    await locator.scrollIntoViewIfNeeded({ timeout: 5000 }).catch(() => {})
    const box = await locator.boundingBox({ timeout: 5000 })
    if (!box) return null
    return {
      x: Math.round(box.x),
      y: Math.round(box.y),
      width: Math.round(box.width),
      height: Math.round(box.height),
      cx: Math.round(box.x + box.width / 2),
      cy: Math.round(box.y + box.height / 2),
    }
  } catch {
    return null
  }
}

export async function recordScenario(projectDir, opts = {}) {
  const dir = resolve(projectDir)
  const config = await loadProductConfig(dir, opts.configPath)
  const scenarioPath = join(dir, 'scenario.mjs')
  if (!existsSync(scenarioPath)) {
    throw new Error(`Missing scenario.mjs in ${dir}`)
  }

  const { default: scenario } = await import(pathToFileURL(scenarioPath).href)
  const locale = opts.locale || opts.lang || 'ru'
  const theme = opts.theme || 'light'
  const viewportMode = opts.viewport || 'desktop'
  const viewport = viewportMode === 'mobile' ? (config.mobileViewport || { width: 390, height: 844 }) : config.viewport
  const fps = DEFAULT_FPS
  const captureKey = opts.captureKey || `${locale}-${theme}-${viewportMode}`
  const headless = opts.headed ? false : true
  const rehearsal = Boolean(opts.rehearsal)
  const pace = normalizePace(opts.pace ?? config.pace)

  // Audio-first timing: if audio-<locale>.json already exists, hold each step long enough
  // for its narration to finish naturally over live UI (zero freeze-frames needed).
  const audioManifestPath = join(dir, 'build', `audio-${locale}.json`)
  const audioManifest = existsSync(audioManifestPath)
    ? JSON.parse(readFileSync(audioManifestPath, 'utf8'))
    : null

  const buildDir = join(dir, 'build')
  mkdirSync(buildDir, { recursive: true })
  const framesDir = join(buildDir, `frames-${captureKey}`)
  if (!rehearsal) {
    rmSync(framesDir, { recursive: true, force: true })
    mkdirSync(framesDir, { recursive: true })
  }

  const videoSize = viewportMode === 'mobile'
    ? { width: viewport.width * 2, height: viewport.height * 2 }
    : { width: 1920, height: 1080 }

  const browser = await chromium.launch({
    ...(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : { channel: 'chrome' }),
    headless,
  })
  const context = await browser.newContext({
    viewport,
    deviceScaleFactor: 2,
    locale: locale === 'ru' ? 'ru-RU' : locale === 'es' ? 'es-ES' : 'en-US',
    colorScheme: theme,
  })

  if (config.setLocale) {
    await config.setLocale(context, locale)
  }
  if (config.setTheme) {
    await config.setTheme(context, theme)
  }

  const page = await context.newPage()

  const applyHideCss = async () => {
    if (!config.hideSelectors?.length) return
    const css = `${config.hideSelectors.join(', ')} { display: none !important; }`
    await page.addStyleTag({ content: css }).catch(() => {})
  }
  page.on('load', () => { applyHideCss().catch(() => {}) })

  const take = { frames: [], steps: [], events: [], cuts: [], startedAt: 0, endedAt: 0 }
  let frameCount = 0
  let currentStep = null
  let failure = null

  const currentStepAudio = () => (currentStep ? audioManifest?.steps?.[currentStep.id] || null : null)
  const currentStepElapsedMs = () => (currentStep ? Math.max(0, Date.now() - currentStep.startedAt - currentStep.cutMs) : 0)
  const cleanWord = w => String(w || '').replace(/^[«»"'„“”()[\].,!?:;—–-]+|[«»"'„“”()[\].,!?:;—–-]+$/g, '')

  let lastPoint = null
  const approach = async (loc, type, label) => {
    await loc.waitFor({ state: 'visible', timeout: 15000 })
    let box = await measureBox(loc)
    let travel = 0
    let hover = 0
    if (!rehearsal) {
      const distance = box && lastPoint ? Math.hypot(box.cx - lastPoint.x, box.cy - lastPoint.y) : 0
      travel = travelMs(distance, pace)
      hover = pacedMs('hoverMs', pace)
      await page.waitForTimeout(travel + hover)
      box = (await measureBox(loc)) || box
    }
    if (!box) return
    take.events.push({
      type,
      stepId: currentStep?.id || null,
      at: Date.now(),
      x: box.cx,
      y: box.cy,
      bbox: { x: box.x, y: box.y, width: box.width, height: box.height },
      label: label || null,
      travelMs: travel,
      hoverMs: hover,
    })
    lastPoint = { x: box.cx, y: box.cy }
  }

  const finishCurrentStep = async () => {
    if (!currentStep) return
    if (!rehearsal) {
      const targetAudioSec = currentStepAudio()?.duration
      const minMs = targetAudioSec
        ? Math.round(targetAudioSec * 1000) + POST_AUDIO_PAD_MS
        : MIN_STEP_MS
      const elapsed = currentStepElapsedMs()
      if (elapsed < minMs) {
        await page.waitForTimeout(minMs - elapsed)
      }
    }
    currentStep.endedAt = Date.now()
    currentStep = null
  }

  const stage = {
    page,
    context,
    config,
    locale,
    theme,
    viewport,
    rehearsal,
    paceInfo() {
      const audio = currentStepAudio()
      const audioDurationMs = audio?.duration ? Math.round(audio.duration * 1000) : 0
      const elapsedMs = currentStepElapsedMs()
      return {
        audioDurationMs,
        elapsedMs,
        remainingMs: Math.max(0, audioDurationMs - elapsedMs),
      }
    },
    async at(fraction) {
      if (rehearsal || !currentStep) return
      const audio = currentStepAudio()
      if (!audio?.duration) return
      const clamped = Math.max(0, Math.min(1, Number(fraction) || 0))
      const targetMs = Math.round(audio.duration * 1000 * clamped)
      const waitMs = targetMs - currentStepElapsedMs()
      if (waitMs > 25) await page.waitForTimeout(waitMs)
    },
    async whenWord(pattern, fallbackFraction = 0.5, leadMs = 140) {
      if (rehearsal || !currentStep) return
      const audio = currentStepAudio()
      if (!audio?.duration) return
      const rx = pattern instanceof RegExp
        ? pattern
        : new RegExp(String(pattern).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i')
      const match = (audio.words || []).find(w => rx.test(cleanWord(w.word)) || rx.test(w.word || ''))
      const targetMs = match
        ? Math.max(0, Math.round(match.start * 1000) - leadMs)
        : Math.round(audio.duration * 1000 * Math.max(0, Math.min(1, fallbackFraction)))
      const waitMs = targetMs - currentStepElapsedMs()
      if (waitMs > 25) await page.waitForTimeout(waitMs)
    },
    async goto(pathOrUrl, waitUntil = 'networkidle') {
      const target = /^https?:\/\//.test(pathOrUrl) ? pathOrUrl : new URL(pathOrUrl, config.baseUrl).href
      await page.goto(target, { waitUntil }).catch(async () => {
        await page.goto(target, { waitUntil: 'domcontentloaded' })
      })
      await applyHideCss()
    },
    async step(id, meta = {}) {
      await finishCurrentStep()
      currentStep = { id, label: meta.label || null, startedAt: Date.now(), endedAt: null, cutMs: 0 }
      take.steps.push(currentStep)
    },
    async zoomOut() {
      take.events.push({
        type: 'zoom_out',
        stepId: currentStep?.id || null,
        at: Date.now(),
        x: Math.round(viewport.width / 2),
        y: Math.round(viewport.height / 2),
        bbox: null,
        label: null,
      })
    },
    async click(locator, clickOpts = {}) {
      const loc = typeof locator === 'string' ? page.locator(locator) : locator
      await approach(loc, 'click', clickOpts.label)
      await loc.click(clickOpts)
      if (!rehearsal) await page.waitForTimeout(clickOpts.afterMs ?? pacedMs('clickDwellMs', pace))
    },
    async type(locator, text, typeOpts = {}) {
      const loc = typeof locator === 'string' ? page.locator(locator) : locator
      await approach(loc, 'type', typeOpts.label)
      await loc.click()
      if (typeOpts.clear) await loc.fill('')
      const str = String(text)
      let delay = typeOpts.delay ?? pacedMs('typeCharMs', pace)
      if (!rehearsal && typeOpts.durationMs && str.length > 0) {
        delay = Math.max(18, Math.min(75, Math.round(typeOpts.durationMs / str.length)))
      }
      await loc.pressSequentially(str, { delay: rehearsal ? 5 : delay })
      if (!rehearsal) await page.waitForTimeout(typeOpts.afterMs ?? pacedMs('typeDwellMs', pace))
    },
    async focus(locator, focusOpts = {}) {
      const loc = typeof locator === 'string' ? page.locator(locator) : locator
      await approach(loc, 'focus', focusOpts.label)
      if (!rehearsal) await page.waitForTimeout(focusOpts.afterMs ?? pacedMs('focusDwellMs', pace))
    },
    async hold(ms = 600) {
      if (rehearsal) return
      await page.waitForTimeout(ms)
    },
    async cut(fn) {
      const from = Date.now() + CUT_KEEPS_MS
      let result
      try {
        result = await fn()
      } finally {
        const to = Date.now()
        if (to > from) {
          take.cuts.push({ from, to })
          if (currentStep) currentStep.cutMs += to - from
        }
      }
      if (!rehearsal) await page.waitForTimeout(pacedMs('cutLookMs', pace))
      return result
    },
  }

  try {
    if (config.auth) {
      await config.auth(page, context, { config, locale, theme })
      await applyHideCss()
    }
    if (scenario.prepare) {
      await scenario.prepare(stage)
      await applyHideCss()
    }

    if (!rehearsal) {
      await page.screencast.start({
        size: videoSize,
        quality: 95,
        onFrame: ({ data }) => {
          const file = join(framesDir, `${String(frameCount++).padStart(6, '0')}.jpg`)
          writeFileSync(file, data)
          take.frames.push({ file, timestamp: Date.now(), size: jpegSize(data) })
        },
      })
      if (opts.nativeActions) {
        await page.screencast.showActions({
          duration: 600,
          style: {
            title: 'display: none',
            point: 'width: 24px; height: 24px; border-radius: 50%; background: rgba(99, 102, 241, .35); border: 2px solid #6366f1',
            highlight: 'outline: 3px solid #6366f1; outline-offset: 2px; border-radius: 8px',
          },
        })
      }
      await page.waitForTimeout(250)
      take.startedAt = take.frames[0]?.timestamp ?? Date.now()
    }

    await scenario.run(stage)
    await finishCurrentStep()
    if (!rehearsal) await page.waitForTimeout(350)
  } catch (err) {
    failure = err
    await page.screenshot({ path: join(buildDir, `failed-${captureKey}.png`) }).catch(() => {})
  } finally {
    take.endedAt = Date.now()
    if (!rehearsal) await page.screencast.stop().catch(() => {})
    if (scenario.cleanup) {
      await scenario.cleanup(stage).catch(() => {})
    }
    await browser.close()
  }

  if (failure) {
    rmSync(framesDir, { recursive: true, force: true })
    throw failure
  }
  if (rehearsal) {
    return { rehearsal: true, steps: take.steps.map(s => s.id), events: take.events.length }
  }
  if (!take.frames.length) {
    throw new Error('Playwright screencast produced zero frames')
  }

  // Keep only the dominant JPEG size (initial frames before viewport settles can differ)
  const counts = {}
  for (const f of take.frames) counts[f.size] = (counts[f.size] || 0) + 1
  const dominant = Object.keys(counts).sort((a, b) => counts[b] - counts[a])[0]
  take.frames = take.frames.filter(f => f.size === dominant)

  const compressed = compressTimeline(take.frames, take.steps, take.events, take.cuts, take.startedAt, take.endedAt, fps)
  const frameListPath = join(framesDir, 'concat.txt')
  const concatLines = compressed.frames.flatMap((frame, i) => {
    const nextMs = compressed.frames[i + 1]?.atMs ?? compressed.endMs
    return [`file '${frame.file}'`, `duration ${Math.max(0.001, (nextMs - frame.atMs) / 1000).toFixed(3)}`]
  })
  writeFileSync(frameListPath, [...concatLines, `file '${compressed.frames.at(-1).file}'`, ''].join('\n'))

  const rawMp4 = join(buildDir, `raw-${captureKey}.mp4`)
  // Append 1.5s cloned tail frame so HyperFrames never hits a black frame on end-of-clip seek.
  execFileSync('ffmpeg', [
    '-y', '-loglevel', 'error',
    '-f', 'concat', '-safe', '0', '-i', frameListPath,
    '-vf', `fps=${fps},scale=${videoSize.width}:${videoSize.height}:flags=lanczos,tpad=stop_mode=clone:stop_duration=1.5`,
    '-c:v', 'libx264', '-preset', 'medium', '-crf', '15', '-pix_fmt', 'yuv420p',
    '-r', String(fps), '-an', '-movflags', '+faststart',
    rawMp4,
  ])
  rmSync(framesDir, { recursive: true, force: true })

  const timeline = {
    version: 1,
    captureKey,
    locale,
    theme,
    viewportMode,
    viewport,
    videoSize,
    fps,
    pace,
    rawVideo: rawMp4,
    duration: compressed.duration,
    totalFrames: compressed.totalFrames,
    steps: compressed.steps,
    events: compressed.events,
    recordedAt: new Date().toISOString(),
  }

  const timelinePath = join(buildDir, `timeline-${captureKey}.json`)
  writeFileSync(timelinePath, JSON.stringify(timeline, null, 2))
  return { rawMp4, timelinePath, timeline }
}
