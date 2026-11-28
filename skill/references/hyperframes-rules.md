# HyperFrames & Rendering Invariants

Rules distilled from production HyperFrames renders (including lessons from `ghost-editor` and live `hyperframes@0.9.104` verification). Breaking any of these causes subtle frame drift, stuck animations, or broken playback.

## 1. Version pinning
- Pin the exact HyperFrames version in `HF_VERSION` (currently `0.9.104`) and invoke the local `node_modules/.bin/hyperframes` binary. Never call unpinned `npx hyperframes`.

## 2. Frame-grid truncation (never round!)
- HyperFrames samples `<video>` at `Math.floor((t - start) * fps)`.
- All clip durations and boundaries MUST be `Math.trunc((frames / fps) * 1e6) / 1e6` (`fgrid()`).
- Rounding `2 / 30` to `0.067` shows the clip a frame late; rounding to `0.066667` repeats frame 0.

## 3. Single pre-assembled plate & audio bus
- Do NOT put 10 trimmed `<video>` clips inside HyperFrames HTML — multi-video seeking causes frame-rounding glitches and slow Chromium decode.
- Instead, `lib/build.mjs` stitches ONE continuous frame-exact `plate.mp4` (extending any step where narration exceeds raw duration via `tpad=stop_mode=clone`) and ONE continuous 48 kHz `mix.wav` (voice + relative SFX + sidechain-ducked music).
- Always append a cloned tail (`tpad=stop_mode=clone:stop_duration=0.5`) to `plate.mp4` so the final 0.4 s never flashes black.

## 4. GSAP timeline & pure-time rendering rules
- Always create `gsap.timeline({ paused: true })` and attach to `window.__timelines['root']`.
- Bundle `gsap.min.js` locally into the HyperFrames folder so renders never depend on CDN access.
- **Pure function of `t`:** drive camera, cursor, step pill, caption visibility, and word highlights from a single `renderAt(clock.t)` callback on one `tl.fromTo(clock, { t: 0 }, { t: duration, ease: 'none', onUpdate })` tween. Chaining multiple `tl.fromTo()` tweens on the same element triggers GSAP's `immediateRender: true` trap and stacks captions/pills at `t = 0`.
- Keep `html, body` on a **solid** background color (put gradients on `.canvas-bg` inside `#root`): gradients on ancestors disable HyperFrames' `drawElementImage` fast-capture path (~2× speedup).
- Encode `plate.mp4` with `-g 30 -keyint_min 30` (1-second GOP) for instant Studio seeking.
- Every `<video>` and `<audio>` element MUST carry an explicit `id` attribute.

## 5. Render flags & delivery re-encode
- Always run `hyperframes lint --json` before rendering and pass `--strict --no-best-effort`.
- Always pass `--video-frame-format png --sdr` for UI screen recordings (PNG avoids double-JPEG smearing on crisp UI text; `--sdr` prevents 10-bit HDR shifts).
- Run `hyperframes render` as a direct foreground child process — NEVER `nohup ... &` (HyperFrames cancels renders if the parent shell exits with `render_cancelled_parent_exited`).
- Re-encode every delivery master via FFmpeg to guaranteed browser-safe **H.264 High@4.2, 8-bit `yuv420p`, BT.709, CRF 18, AAC 192k 48kHz, `+faststart`**.

## 6. Two-gate visual verification
1. **Before slow render (~3 s):** inspect `build/approval-<lang>-<layout>.html` (1 frame per step + active `bbox` overlay + auto-flip status + warnings).
2. **After render:** check `out/<video>.mp4.qa.json` (PASS required) AND extract 2–3 rendered frames via `ffmpeg -ss <t> -i <mp4> -frames:v 1` and view them with your eyes to confirm crisp typography, zoom framing, cursor alignment, and zero clipping.
