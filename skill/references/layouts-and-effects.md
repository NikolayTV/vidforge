# Layouts, Safe Zones, and Audio Effects

## 1. Built-in layouts (zero re-recording to switch!)

| Layout | Canvas | Best for | Camera behavior | Captions |
|---|---|---|---|---|
| `docs-16x9` | `1920×1080` | Help Center articles, product docs, YouTube | Gentle focus zoom (`1.0× → 1.20×`) centered on active `bbox`, relaxing between steps; branded frame + step pill + progress bar | **Clean by default** (`burnCaptions: false`) so HTML5 `<track>` `.vtt` subtitles never double up; pass `--captions` to burn in |
| `social-9x16` | `1080×1920` | Reels, Shorts, TikTok, mobile onboarding | Title header at top; dynamic follow-cam zoom (`1.75× → 2.05×`) panning across desktop capture toward active `bbox` (or `1.0× → 1.15×` when captured with `--viewport mobile`) | Bold word-highlighted captions in lower safe zone |
| `raw-16x9` | `1920×1080` | Technical demos, compliance recordings | `1.0×` full-bleed, no backdrop or step pills; crisp vector cursor + click ripple | Auto-placed bottom or top |

## 2. Auto Safe-Zone Guard (UI-aware caption placement)

Captions covering input fields or bottom modal buttons are the #1 reason scripted tutorials fail review.
- `lib/build.mjs` checks every recorded event's `bbox` in each step: if `(bbox.y + bbox.height) / viewport.height > 0.70`, that step's caption automatically flips to the **top** edge.
- `approval.html` highlights flipped steps in amber and overlays red `bbox` boxes on step thumbnails so you verify at a glance before rendering.

## 3. Multi-language strategies

- **Native UI per language (best for Help Center):**
  ```bash
  vidforge voice ./videos/kb --lang ru,en
  vidforge record ./videos/kb --lang ru
  vidforge record ./videos/kb --lang en
  vidforge build ./videos/kb --lang ru,en --layout docs-16x9
  ```
  Each language records with its own UI locale and audio-first step durations (zero freeze-holds).

- **One UI capture → N voiceover languages (fastest):**
  ```bash
  vidforge voice ./videos/kb --lang ru,en,es
  vidforge record ./videos/kb --lang en
  vidforge build ./videos/kb --lang ru,en,es --capture en-light-desktop --layout docs-16x9
  ```
  When a translated line is longer than the recorded step, `build` automatically clones the quiet final frame (`tpad=stop_mode=clone`) for the exact frame difference so speech never drifts past clicks.

## 4. Audio Effects (`effects`)

Configured in `video.config.mjs`, overridable per video in `script.yaml` or via CLI flags (`--sfx`, `--no-sfx`, `--music <file>`, `--no-music`):

- **Voice loudness first:** every TTS clip is normalized to `-16 LUFS / -1.5 dBTP` WAV before mixing. Never lift the finished mix.
- **UI SFX (`effects.sfx`):** built-in CC0 `click.wav` (on every `click` / `type` event) and `step.wav` (on step transitions). Gain is computed strictly relative to measured voice level (`clickRelDb: -14`, `stepRelDb: -16`), so SFX never overpowers narration.
- **Background music (`effects.music`):** supply a licensed MP3/WAV bed (`file`). Loops/trims to exact composition length, applies `-22 dB` base level, smooth **sidechain ducking** keyed by the voice bus (`sidechaincompress`: ducks cleanly whenever narration speaks, lifts gently in pauses), and fades out cleanly (`fadeOutS: 0.8`).

## 5. Embedding in VitePress / Docs

For Help Center pages, ship the `docs-16x9` MP4 alongside `.vtt` tracks so readers can toggle subtitles and stay lightweight:

```html
<video controls playsinline preload="metadata" style="width:100%;border-radius:12px">
  <source src="/video/agent/knowledge-base-ru.mp4" type="video/mp4" />
  <track kind="subtitles" srclang="ru" label="Русский" src="/video/agent/knowledge-base-ru.vtt" default />
  <track kind="subtitles" srclang="en" label="English" src="/video/agent/knowledge-base-en.vtt" />
</video>
```
