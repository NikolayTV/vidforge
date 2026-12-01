#!/usr/bin/env node
import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { resolve } from 'node:path'

import { buildComposition } from '../lib/build.mjs'
import { loadProductConfig } from '../lib/config.mjs'
import { generateCover } from '../lib/cover.mjs'
import { runQa } from '../lib/qa.mjs'
import { recordScenario } from '../lib/record.mjs'
import { hyperframesBin, pinnedHfVersion, renderComposition, runHyperframesSnapshot } from '../lib/render.mjs'
import { ensureBuiltinSfx } from '../lib/sfx.mjs'
import { buildVoiceForLang } from '../lib/tts.mjs'

function parseArgs(argv) {
  const positional = []
  const flags = {}
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (!arg.startsWith('--')) {
      positional.push(arg)
      continue
    }
    const eq = arg.indexOf('=')
    if (eq !== -1) {
      flags[arg.slice(2, eq)] = arg.slice(eq + 1)
    } else if (arg.startsWith('--no-')) {
      flags[arg.slice(5)] = false
    } else {
      const next = argv[i + 1]
      if (next && !next.startsWith('--')) {
        flags[arg.slice(2)] = next
        i++
      } else {
        flags[arg.slice(2)] = true
      }
    }
  }
  return { positional, flags }
}

function cmdExists(bin, args = ['--version']) {
  const res = spawnSync(bin, args, { encoding: 'utf8' })
  return { ok: res.status === 0, line: (res.stdout || res.stderr || '').split('\n')[0]?.trim() || '' }
}

async function runDoctor(projectDir, flags) {
  const dir = projectDir ? resolve(projectDir) : process.cwd()
  const config = await loadProductConfig(dir, flags.config)
  const checks = [
    ['Node.js (>=22)', Number(process.versions.node.split('.')[0]) >= 22, `v${process.versions.node}`],
    ['FFmpeg', cmdExists('ffmpeg', ['-version']).ok, cmdExists('ffmpeg', ['-version']).line],
    ['FFprobe', cmdExists('ffprobe', ['-version']).ok, cmdExists('ffprobe', ['-version']).line],
    ['HyperFrames (pinned)', existsSync(hyperframesBin()), `v${pinnedHfVersion()}`],
    ['Built-in CC0 SFX', Boolean(ensureBuiltinSfx().click), 'click.wav + step.wav ready'],
    [
      'xAI / Gateway credentials',
      Boolean((process.env.LLM_GATEWAY_URL && process.env.LLM_GATEWAY_TOKEN) || process.env.XAI_API_KEY || config.tts?.gatewayUrl),
      process.env.LLM_GATEWAY_URL
        ? `gateway (${process.env.LLM_GATEWAY_URL})`
        : process.env.XAI_API_KEY
          ? 'direct XAI_API_KEY'
          : 'not set (set LLM_GATEWAY_URL+LLM_GATEWAY_TOKEN or XAI_API_KEY, or use --mock)',
    ],
  ]

  let allOk = true
  for (const [label, ok, detail] of checks) {
    if (!ok) allOk = false
    console.log(`${ok ? '✓' : '✗'} ${label.padEnd(28)} ${detail}`)
  }
  if (!allOk) process.exitCode = 1
}

function printUsage() {
  console.log(`vidforge — scripted product tutorial video pipeline

Usage:
  vidforge doctor [projectDir]
  vidforge voice  <projectDir> --lang ru [--voice eve] [--mock] [--direct] [--no-cache]
  vidforge record <projectDir> --lang ru [--theme light] [--viewport desktop|mobile] [--rehearsal] [--headed] [--pace 1.0]
  vidforge build  <projectDir> --lang ru [--layout docs-16x9|social-9x16|raw-16x9] [--capture key] [--no-captions] [--sfx] [--music path]
  vidforge render <projectDir> --lang ru [--layout docs-16x9] [--draft] [--out path] [--workers N]
  vidforge qa     <video.mp4> [--plan build/plan-...json]
  vidforge cover  <projectDir> --prompt "..." [--aspect-ratio 16:9] [--out path]
  vidforge all    <projectDir> --lang ru,en --layout docs-16x9,social-9x16 [--draft] [--mock] [--sfx] [--music path] [--pace 1.0]
`)
}

async function main() {
  const { positional, flags } = parseArgs(process.argv.slice(2))
  const [cmd, target] = positional
  if (!cmd || cmd === 'help' || flags.help) {
    printUsage()
    return
  }

  if (cmd === 'doctor') {
    await runDoctor(target, flags)
    return
  }

  if (!target) {
    console.error(`Missing project/file argument for "${cmd}".`)
    printUsage()
    process.exit(2)
  }

  if (cmd === 'voice') {
    const langs = String(flags.lang || 'ru').split(',').map(s => s.trim()).filter(Boolean)
    for (const lang of langs) {
      const res = await buildVoiceForLang(target, lang, {
        configPath: flags.config,
        voice: flags.voice,
        speed: flags.speed,
        mock: Boolean(flags.mock),
        direct: Boolean(flags.direct),
        noCache: flags.cache === false,
      })
      console.log(`[voice:${lang}] ${res.manifestPath} (api=${res.apiCalls}, cache=${res.cacheHits}, transport=${res.manifest.transport})`)
    }
    return
  }

  if (cmd === 'record') {
    const res = await recordScenario(target, {
      configPath: flags.config,
      lang: flags.lang || 'ru',
      locale: flags.locale || flags.lang || 'ru',
      theme: flags.theme || 'light',
      viewport: flags.viewport || 'desktop',
      captureKey: flags.capture,
      rehearsal: Boolean(flags.rehearsal),
      headed: Boolean(flags.headed),
      nativeActions: Boolean(flags['native-actions']),
      pace: flags.pace,
    })
    if (res.rehearsal) {
      console.log(`[rehearsal] OK — steps: ${res.steps.join(', ')} (${res.events} UI events)`)
    } else {
      console.log(`[record] ${res.rawMp4} (${res.timeline.duration}s, ${res.timeline.steps.length} steps, ${res.timeline.events.length} events)`)
    }
    return
  }

  if (cmd === 'build') {
    const langs = String(flags.lang || 'ru').split(',').map(s => s.trim()).filter(Boolean)
    const layouts = String(flags.layout || 'docs-16x9').split(',').map(s => s.trim()).filter(Boolean)
    for (const lang of langs) {
      for (const layout of layouts) {
        const res = await buildComposition(target, {
          configPath: flags.config,
          lang,
          layout,
          capture: flags.capture,
          theme: flags.theme,
          viewport: flags.viewport,
          captions: flags.captions,
          sfx: flags.sfx,
          music: flags.music,
          noMusic: flags.music === false,
        })
        console.log(`[build:${lang}:${layout}] ${res.planPath}`)
        console.log(`  approval: ${res.approvalPath}`)
        console.log(`  subtitles: ${res.vttPath}`)
        if (res.plan.warnings.length) {
          for (const w of res.plan.warnings) console.log(`  warn: ${w}`)
        }
      }
    }
    return
  }

  if (cmd === 'render') {
    const langs = String(flags.lang || 'ru').split(',').map(s => s.trim()).filter(Boolean)
    const layouts = String(flags.layout || 'docs-16x9').split(',').map(s => s.trim()).filter(Boolean)
    for (const lang of langs) {
      for (const layout of layouts) {
        const res = renderComposition(target, {
          lang,
          layout,
          draft: Boolean(flags.draft),
          out: flags.out,
          outDir: flags['out-dir'],
          workers: flags.workers,
        })
        const qa = runQa(res.mp4, { planPath: res.planPath, draft: Boolean(flags.draft) })
        console.log(`[render:${lang}:${layout}] ${res.mp4} (${qa.report.duration}s, ${qa.report.sizeMb} MB) — QA: ${qa.report.pass ? 'PASS' : 'FAIL'}`)
        if (res.vtt) console.log(`  vtt: ${res.vtt}`)
        if (res.poster) console.log(`  poster: ${res.poster}`)
        if (!qa.report.pass) {
          for (const c of qa.report.checks.filter(x => !x.pass)) console.error(`  FAIL ${c.name}: ${c.detail}`)
          process.exitCode = 1
        }
      }
    }
    return
  }

  if (cmd === 'snapshot') {
    const lang = flags.lang || 'ru'
    const layout = flags.layout || 'docs-16x9'
    const hfDir = resolve(target, 'build', `hf-${lang}-${layout}`)
    const times = String(flags.at || '0.5,2.0').split(',').map(Number)
    const outDir = resolve(flags.out || resolve(target, 'build', `snaps-${lang}-${layout}`))
    runHyperframesSnapshot(hfDir, times, outDir)
    console.log(`[snapshot] ${outDir}`)
    return
  }

  if (cmd === 'qa') {
    const qa = runQa(target, { planPath: flags.plan, draft: Boolean(flags.draft) })
    console.log(JSON.stringify(qa.report, null, 2))
    if (!qa.report.pass) process.exitCode = 1
    return
  }

  if (cmd === 'cover') {
    const res = await generateCover(target, {
      configPath: flags.config,
      prompt: flags.prompt,
      aspectRatio: flags['aspect-ratio'],
      resolution: flags.resolution,
      quality: flags.quality,
      model: flags.model,
      out: flags.out,
      direct: Boolean(flags.direct),
    })
    console.log(`[cover] ${res.outPath} (${res.model})`)
    return
  }

  if (cmd === 'all') {
    const langs = String(flags.lang || 'ru').split(',').map(s => s.trim()).filter(Boolean)
    const layouts = String(flags.layout || 'docs-16x9').split(',').map(s => s.trim()).filter(Boolean)
    for (const lang of langs) {
      await buildVoiceForLang(target, lang, {
        configPath: flags.config,
        mock: Boolean(flags.mock),
        direct: Boolean(flags.direct),
      })
      if (!flags['skip-record'] && (flags['record-each-lang'] || lang === langs[0])) {
        await recordScenario(target, {
          configPath: flags.config,
          lang,
          locale: lang,
          theme: flags.theme || 'light',
          viewport: flags.viewport || 'desktop',
          headed: Boolean(flags.headed),
          pace: flags.pace,
        })
      }
      for (const layout of layouts) {
        await buildComposition(target, {
          configPath: flags.config,
          lang,
          layout,
          capture: flags.capture,
          theme: flags.theme,
          viewport: flags.viewport,
          captions: flags.captions,
          sfx: flags.sfx,
          music: flags.music,
        })
        const res = renderComposition(target, { lang, layout, draft: Boolean(flags.draft), workers: flags.workers })
        const qa = runQa(res.mp4, { planPath: res.planPath, draft: Boolean(flags.draft) })
        console.log(`[all:${lang}:${layout}] ${res.mp4} (${qa.report.duration}s, ${qa.report.sizeMb} MB) — QA: ${qa.report.pass ? 'PASS' : 'FAIL'}`)
        if (!qa.report.pass) process.exitCode = 1
      }
    }
    return
  }

  console.error(`Unknown command: ${cmd}`)
  printUsage()
  process.exit(2)
}

main().catch(err => {
  console.error(`[vidforge error] ${err.message}`)
  process.exit(1)
})
