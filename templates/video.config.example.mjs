// Product adapter template — place at the root of your product's videos/ directory.
export default {
  baseUrl: process.env.VIDFORGE_BASE_URL || 'https://app.example.com',
  viewport: { width: 1440, height: 810 },
  mobileViewport: { width: 390, height: 844 },
  hideSelectors: ['.cookie-banner', '.intercom-launcher'],
  brand: {
    name: 'MyProduct',
    logoText: 'MyProduct',
    accent: '#6366f1',
    onAccent: '#ffffff',
    bgStart: '#0f172a',
    bgEnd: '#1e1b4b',
    captionBg: 'rgba(15, 23, 42, 0.88)',
    captionText: '#ffffff',
  },
  tts: {
    model: 'xai/grok-tts',
    format: 'mp3',
    sampleRate: 24000,
    bitRate: 128000,
    speed: 1.0,
    voiceByLang: {
      en: 'eve',
      ru: 'eve',
      es: 'eve',
      default: 'eve',
    },
  },
  effects: {
    sfx: {
      enabled: true,
      clickRelDb: -14,
      stepRelDb: -16,
    },
    music: {
      enabled: false,
      file: null, // path to your licensed MP3/WAV background bed
      baseDb: -22,
      duckDb: -32,
      fadeOutS: 0.8,
    },
  },
  async setLocale(context, lang) {
    await context.addInitScript(locale => {
      localStorage.setItem('locale', locale)
    }, lang)
  },
  async setTheme(context, theme) {
    await context.addInitScript(mode => {
      localStorage.setItem('theme', mode)
    }, theme)
  },
  async auth(page, _context, { config }) {
    // Optional: sign in with a dedicated QA/demo account before recording begins.
    await page.goto(`${config.baseUrl}/login`, { waitUntil: 'networkidle' })
  },
}
