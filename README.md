# vidforge

Scripted product tutorial videos as code: **Playwright capture** + **xAI TTS & word timestamps** + **HyperFrames multi-layout rendering** + **automated QA**.

Works with any web product via a single `video.config.mjs` adapter, and ships with a cross-product agent skill (`skill/SKILL.md`).

## Quick start

```bash
npm install
npm test
node bin/vidforge.mjs doctor
```

## Credentials (xAI TTS & optional cover image generation)

Two transports are supported automatically:

1. **Via `llm-gateway` (recommended inside ReplyBuddy):**
   ```bash
   export LLM_GATEWAY_URL=http://127.0.0.1:18090
   export LLM_GATEWAY_TOKEN=...
   ```
2. **Direct xAI API (any external product):**
   ```bash
   export XAI_API_KEY=xai-...
   ```
   You can also save credentials once in a gitignored `.env` at the root of this `vidforge` repo; `loadProductConfig` loads `<projectDir>/.env`, `<configDir>/.env`, and `<vidforgeRoot>/.env` automatically.
3. **Offline / CI dry run:** pass `--mock` to `voice` or `all`.

## Operating modes (see `skill/SKILL.md`)

- **Feature Review Demo:** single language (`--lang ru`), full 1080p `docs-16x9 --captions --sfx`, duration matching the real feature flow (20 s up to several minutes), generated outside git (e.g. `/tmp/vidforge-demos/<slug>/`) for PR / autonomous-cycle review.
- **Help Center / Docs Tutorial:** multi-language, clean 1080p `docs-16x9` (no burned captions by default; pairs with `.vtt` `<track>`) plus optional `social-9x16` reels with word-highlighted captions.

## Pipeline commands

```bash
# 1. Verify selectors fast (headless, ~5s)
vidforge record ./videos/my-flow --lang ru --rehearsal

# 2. Generate voiceover + exact word timestamps (-16 LUFS WAV, content-cached)
vidforge voice ./videos/my-flow --lang ru,en

# 3. Record live UI (audio-first hold timing, clean plate + timeline.json)
vidforge record ./videos/my-flow --lang ru

# 4. Compile layouts + approval.html contact sheet + .vtt subtitles (no re-record!)
vidforge build ./videos/my-flow --lang ru,en --layout docs-16x9,social-9x16 --sfx

# 5. Inspect build/approval-<lang>-<layout>.html, then render + QA
vidforge render ./videos/my-flow --lang ru --layout docs-16x9 --draft   # fast 720p preview
vidforge render ./videos/my-flow --lang ru --layout docs-16x9           # 1080p H.264 master + QA
```

## Layouts

- `docs-16x9` (`1920×1080`): branded frame, gentle focus zoom on active element, smooth vector cursor + click ring, step pill, progress bar, auto safe-zone captions (flips top automatically when active element is in bottom 30%).
- `social-9x16` (`1080×1920`): vertical title header, follow-cam zoom tracking clicks across desktop UI (or native 1:1 framing for `--viewport mobile`), word-highlighted captions in safe band.
- `raw-16x9` (`1920×1080`): frameless full-bleed UI with vector cursor and auto safe-zone captions.

## Effects (`effects`)

- **UI SFX (`--sfx` or `effects.sfx.enabled`):** built-in CC0 `click.wav` and `step.wav` mixed strictly relative to measured voice level (`-14 dB` / `-16 dB`).
- **Background music (`--music <file>` or `effects.music`):** loops/trims licensed bed and sidechain-ducks smoothly under voice, with fade-out.
