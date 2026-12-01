import { existsSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import YAML from 'yaml'

const vidforgeRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')

export const DEFAULT_BRAND = {
  name: 'Product',
  accent: '#6366f1',
  onAccent: '#ffffff',
  bgStart: '#0f172a',
  bgEnd: '#1e1b4b',
  surface: '#ffffff',
  text: '#0f172a',
  captionBg: 'rgba(15, 23, 42, 0.88)',
  captionText: '#ffffff',
  fontFamily: 'Inter, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif',
  logoText: '',
}

export const DEFAULT_TTS = {
  model: 'xai/grok-tts',
  format: 'mp3',
  sampleRate: 24000,
  bitRate: 128000,
  speed: 1.0,
  voiceByLang: {
    ru: 'eve',
    en: 'eve',
    es: 'eve',
    default: 'eve',
  },
}

export const DEFAULT_EFFECTS = {
  sfx: {
    enabled: false,
    clickRelDb: -14,
    stepRelDb: -16,
  },
  music: {
    enabled: false,
    file: null,
    baseDb: -22,
    duckDb: -32,
    fadeOutS: 0.8,
  },
}

export function loadDotEnv(dir) {
  const envPath = join(dir, '.env')
  if (!existsSync(envPath)) return
  const lines = readFileSync(envPath, 'utf8').split(/\r?\n/)
  for (const raw of lines) {
    const line = raw.trim()
    if (!line || line.startsWith('#')) continue
    const eq = line.indexOf('=')
    if (eq <= 0) continue
    const key = line.slice(0, eq).trim()
    let val = line.slice(eq + 1).trim()
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1)
    }
    if (!(key in process.env)) process.env[key] = val
  }
}

export function findProductConfig(startDir) {
  let cur = resolve(startDir)
  for (let i = 0; i < 6; i++) {
    for (const name of ['video.config.mjs', 'vidforge.config.mjs']) {
      const candidate = join(cur, name)
      if (existsSync(candidate)) return candidate
    }
    const parent = dirname(cur)
    if (parent === cur) break
    cur = parent
  }
  return null
}

export async function loadProductConfig(projectDir, explicitConfigPath) {
  const cfgPath = explicitConfigPath ? resolve(explicitConfigPath) : findProductConfig(projectDir)
  if (!cfgPath) {
    loadDotEnv(resolve(projectDir))
    loadDotEnv(vidforgeRoot)
    return {
      configPath: null,
      configDir: resolve(projectDir),
      baseUrl: process.env.VIDFORGE_BASE_URL || 'http://localhost:5173',
      viewport: { width: 1440, height: 810 },
      pace: 1,
      hideSelectors: [],
      brand: { ...DEFAULT_BRAND },
      tts: { ...DEFAULT_TTS },
      effects: structuredClone(DEFAULT_EFFECTS),
    }
  }

  const configDir = dirname(cfgPath)
  loadDotEnv(resolve(projectDir))
  loadDotEnv(configDir)
  loadDotEnv(vidforgeRoot)

  const mod = await import(pathToFileURL(cfgPath).href)
  const raw = mod.default || mod
  return {
    configPath: cfgPath,
    configDir,
    baseUrl: raw.baseUrl || process.env.VIDFORGE_BASE_URL || 'http://localhost:5173',
    viewport: raw.viewport || { width: 1440, height: 810 },
    mobileViewport: raw.mobileViewport || { width: 390, height: 844 },
    pace: raw.pace ?? 1,
    hideSelectors: raw.hideSelectors || [],
    auth: raw.auth,
    setLocale: raw.setLocale,
    setTheme: raw.setTheme,
    brand: { ...DEFAULT_BRAND, ...(raw.brand || {}) },
    tts: {
      ...DEFAULT_TTS,
      ...(raw.tts || {}),
      voiceByLang: { ...DEFAULT_TTS.voiceByLang, ...(raw.tts?.voiceByLang || {}) },
    },
    effects: {
      sfx: { ...DEFAULT_EFFECTS.sfx, ...(raw.effects?.sfx || {}) },
      music: { ...DEFAULT_EFFECTS.music, ...(raw.effects?.music || {}) },
    },
  }
}

export function loadScriptYaml(projectDir) {
  const scriptPath = join(resolve(projectDir), 'script.yaml')
  if (!existsSync(scriptPath)) {
    throw new Error(`Missing script.yaml in ${projectDir}`)
  }
  const doc = YAML.parse(readFileSync(scriptPath, 'utf8'))
  if (!doc || typeof doc !== 'object' || !doc.languages) {
    throw new Error(`Invalid script.yaml in ${projectDir}: expected top-level "languages" map`)
  }
  return doc
}
