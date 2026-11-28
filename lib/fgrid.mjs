// Frame-grid math and time formatting utilities.
// HyperFrames samples <video> at floor((t - start) * fps), so clip boundaries
// must be integer frame counts divided by fps and TRUNCATED (never rounded) to 6 decimals.

export const DEFAULT_FPS = 30

export function toFrames(seconds, fps = DEFAULT_FPS) {
  return Math.max(0, Math.round(Number(seconds || 0) * fps))
}

export function fgrid(frames, fps = DEFAULT_FPS) {
  return Math.trunc((frames / fps) * 1e6) / 1e6
}

export function snapSeconds(seconds, fps = DEFAULT_FPS) {
  return fgrid(toFrames(seconds, fps), fps)
}

export function formatVttTime(seconds) {
  const ms = Math.max(0, Math.round(Number(seconds || 0) * 1000))
  const hours = Math.floor(ms / 3_600_000)
  const mins = Math.floor((ms % 3_600_000) / 60_000)
  const secs = Math.floor((ms % 60_000) / 1000)
  const rem = ms % 1000
  const pad = (n, w = 2) => String(n).padStart(w, '0')
  return `${pad(hours)}:${pad(mins)}:${pad(secs)}.${pad(rem, 3)}`
}

export function escapeHtml(str) {
  return String(str ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;')
}
