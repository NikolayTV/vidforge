import { execFileSync, spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')

export function pinnedHfVersion() {
  return readFileSync(join(repoRoot, 'HF_VERSION'), 'utf8').trim()
}

export function hyperframesBin() {
  const local = join(repoRoot, 'node_modules', '.bin', 'hyperframes')
  if (existsSync(local)) return local
  throw new Error(`Pinned hyperframes binary not found at ${local}. Run "npm install" in ${repoRoot}.`)
}

export function runHyperframesLint(hfDir) {
  const res = spawnSync(hyperframesBin(), ['lint', hfDir, '--json'], {
    encoding: 'utf8',
    cwd: hfDir,
  })
  const raw = (res.stdout || '').trim()
  let parsed = null
  const start = raw.indexOf('{')
  if (start !== -1) {
    try {
      parsed = JSON.parse(raw.slice(start))
    } catch {
      parsed = null
    }
  }
  return {
    ok: res.status === 0 && (parsed?.errorCount ?? 0) === 0,
    status: res.status,
    parsed,
    stdout: res.stdout,
    stderr: res.stderr,
  }
}

export function runHyperframesSnapshot(hfDir, timestamps, outDir) {
  mkdirSync(outDir, { recursive: true })
  const atArg = timestamps.map(t => Number(t).toFixed(2)).join(',')
  const res = spawnSync(
    hyperframesBin(),
    ['snapshot', hfDir, '--at', atArg, '--no-end', '--output', outDir],
    { encoding: 'utf8', cwd: hfDir }
  )
  if (res.status !== 0) {
    throw new Error(`hyperframes snapshot failed (${res.status}): ${res.stderr || res.stdout}`)
  }
  return outDir
}

// Render composition via pinned HyperFrames CLI (foreground child process so it never hits
// render_cancelled_parent_exited) and normalize output to H.264 8-bit yuv420p BT.709 +faststart.
export function renderComposition(projectDir, opts = {}) {
  const dir = resolve(projectDir)
  const lang = opts.lang || 'ru'
  const layout = opts.layout || 'docs-16x9'
  const planPath = join(dir, 'build', `plan-${lang}-${layout}.json`)
  if (!existsSync(planPath)) {
    throw new Error(`Missing build plan: ${planPath}. Run "vidforge build ${projectDir} --lang ${lang} --layout ${layout}" first.`)
  }

  const plan = JSON.parse(readFileSync(planPath, 'utf8'))
  const lint = runHyperframesLint(plan.hfDir)
  if (!lint.ok) {
    throw new Error(`HyperFrames lint failed for ${plan.hfDir}:\n${lint.stdout || lint.stderr}`)
  }

  const outDir = resolve(opts.outDir || join(dir, 'out'))
  mkdirSync(outDir, { recursive: true })
  const suffix = opts.draft ? '.preview' : ''
  const finalMp4 = resolve(opts.out || join(outDir, `${plan.slug}-${lang}-${layout}${suffix}.mp4`))
  const rawRenderMp4 = join(dir, 'build', `hf-render-${lang}-${layout}${suffix}.mp4`)

  const args = [
    'render',
    plan.hfDir,
    '--output', rawRenderMp4,
    '--fps', String(plan.fps || 30),
    '--quality', opts.draft ? 'draft' : 'looks',
    '--video-frame-format', 'png',
    '--sdr',
    '--strict',
    '--no-best-effort',
  ]
  if (opts.workers) args.push('--workers', String(opts.workers))

  const res = spawnSync(hyperframesBin(), args, {
    cwd: plan.hfDir,
    stdio: 'inherit',
  })
  if (res.status !== 0 || !existsSync(rawRenderMp4)) {
    throw new Error(`hyperframes render failed with exit code ${res.status}`)
  }

  // Delivery re-encode guarantees 8-bit H.264 yuv420p BT.709 +faststart (compatible with all browsers & VitePress).
  const vf = opts.draft
    ? (plan.width > plan.height ? 'scale=1280:720:flags=lanczos' : 'scale=720:1280:flags=lanczos')
    : null
  const ffArgs = [
    '-y', '-loglevel', 'error',
    '-i', rawRenderMp4,
    ...(vf ? ['-vf', vf] : []),
    '-c:v', 'libx264',
    '-profile:v', 'high',
    '-level', '4.2',
    '-pix_fmt', 'yuv420p',
    '-colorspace', 'bt709',
    '-color_primaries', 'bt709',
    '-color_trc', 'bt709',
    '-crf', opts.draft ? '22' : '18',
    '-preset', opts.draft ? 'fast' : 'medium',
    '-c:a', 'aac',
    '-b:a', '192k',
    '-ar', '48000',
    '-movflags', '+faststart',
    finalMp4,
  ]
  execFileSync('ffmpeg', ffArgs)

  const outVtt = join(dirname(finalMp4), `${plan.slug}-${lang}.vtt`)
  if (existsSync(plan.vttPath)) {
    copyFileSync(plan.vttPath, outVtt)
  }

  // Extract a crisp 1280x720 JPEG poster from frame 0.05s (matches the branded intro card when present).
  const outPoster = join(dirname(finalMp4), `${plan.slug}-${lang}-poster.jpg`)
  if (!opts.draft) {
    execFileSync('ffmpeg', [
      '-y', '-loglevel', 'error',
      '-ss', '0.05',
      '-i', finalMp4,
      '-frames:v', '1',
      '-vf', 'scale=1280:-2:flags=lanczos',
      '-q:v', '3',
      outPoster,
    ])
  }

  return {
    mp4: finalMp4,
    vtt: existsSync(outVtt) ? outVtt : null,
    poster: existsSync(outPoster) ? outPoster : null,
    planPath,
    plan,
  }
}
