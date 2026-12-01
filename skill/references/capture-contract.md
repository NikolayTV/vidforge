# Capture Contract (`timeline.json`, `audio.json`, `scenario.mjs`, `script.yaml`)

## 1. Directory layout per video project (`$P`)

```text
videos/
├── video.config.mjs           # One product adapter shared by all videos in the repo
└── <slug>/
    ├── scenario.mjs           # ~25-45 lines: Playwright actions keyed to step IDs
    ├── script.yaml            # Multilingual narration keyed by the same step IDs
    ├── build/                 # Intermediate artifacts (gitignored)
    │   ├── audio-<lang>.json
    │   ├── timeline-<locale>-<theme>-<viewport>.json
    │   ├── raw-<locale>-<theme>-<viewport>.mp4
    │   ├── approval-<lang>-<layout>.html
    │   ├── plan-<lang>-<layout>.json
    │   └── hf-<lang>-<layout>/
    └── out/                   # Final H.264 8-bit MP4s, .vtt sidecars, .qa.json reports
```

## 2. Locale-independent selector rules

One `scenario.mjs` must record every UI language (`ru`, `en`, `es`, ...) without edits:

- **Prefer:** `[data-testid="..."]`, semantic structure (`.agent-knowledge > button`, `.modal footer button`), input types (`input[type="email"]`, `textarea`), `href` prefixes (`a[href^="/agent/connections"]`).
- **Avoid:** visible localized text (`getByRole('button', { name: 'Сохранить' })`) unless mapped via a small `COPY[stage.locale]` dictionary inside the scenario.
- **Test inputs:** keep a tiny `COPY = { ru: {...}, en: {...} }` object in `scenario.mjs` for typed form values so the UI looks authentic in every locale.

## 3. `stage` API inside `scenario.mjs`

| Method | Purpose | Logged to `timeline.json` |
|---|---|---|
| `stage.goto(path)` | Navigate relative to `config.baseUrl` and inject `hideSelectors` CSS | — |
| `stage.step(id)` | Start narrative beat matching `script.yaml`; automatically holds previous step for `max(actionMs, audioDurationMs + 380ms)` | `steps[]` (`startFrame`, `endFrame`) |
| `stage.click(locator, opts)` | Wait visible, scroll into view, wait the cursor's travel from the previous event (by distance) plus a short hover, re-measure, capture `bbox` + center `(x, y)` with `travelMs`/`hoverMs`, click, dwell 700 ms (`afterMs` overrides) | `events[]` (`type: "click"`) |
| `stage.type(locator, text, opts)` | Travel + hover like `click`, capture `bbox`, click, type at 70 ms per character (`delay` overrides, or `{ durationMs }` to span a spoken clause), dwell 500 ms | `events[]` (`type: "type"`) |
| `stage.focus(locator)` | Travel + hover like `click`, capture `bbox` + cursor target without clicking (guides camera zoom), then rest on it 900 ms | `events[]` (`type: "focus"`) |
| `stage.at(fraction)` | Wait until `fraction` (`0..1`) of current step's voiceover duration has elapsed (no-op in `--rehearsal`) | — |
| `stage.whenWord(pattern, fallback, leadMs)` | Sync next action to a spoken word using native xAI word timestamps (no-op in `--rehearsal`) | — |
| `stage.zoomOut()` | Smoothly pull camera back to `1.0x` overview when context changes | `events[]` (`type: "zoom_out"`) |
| `stage.cut(async () => ...)` | Excise loading waits/spinners while preserving 350 ms click response, then keep 400 ms on the loaded screen | Shifts subsequent frame timestamps |
| `stage.hold(ms)` | Extra hold only where the picture needs more than the engine's pacing gives (e.g. an animation to finish) | — |

All waits above are scaled by one multiplier `pace` (default `1`, larger is slower): `pace` in `video.config.mjs` or `--pace` on `record`/`all`. Rehearsal skips them. The builder moves the overlaid cursor over exactly the recorded `travelMs`, rests it for `hoverMs` before the click, and pans the camera along with that move.

## 4. Lifecycle hooks

- `prepare(stage)`: runs off-camera BEFORE recording starts (navigate to clean route, remove stale demo entries).
- `run(stage)`: runs on-camera.
- `cleanup(stage)`: runs off-camera AFTER `screencast.stop()` so QA/demo accounts stay clean.

## 5. Audio manifest (`build/audio-<lang>.json`)

Produced by `vidforge voice` via xAI `POST /v1/tts` (`with_timestamps: true`, routed through `llm-gateway` or direct `api.x.ai`):
- Normalized to 48 kHz stereo PCM WAV at `-16 LUFS / -1.5 dBTP` (avoids MP3 priming delay drift across cuts).
- Word-level timings extracted directly from xAI `audio_timestamps.graph_chars` + `graph_times` (inline speech tags like `[pause]` stripped from displayed captions).
- Content-addressed SHA-256 cache under `build/tts-cache/`: editing one line only re-synthesizes that one step.
