export const PACING = {
  travelBaseMs: 350,
  travelMsPerPx: 0.55,
  travelMinMs: 400,
  travelMaxMs: 1100,
  hoverMs: 220,
  clickDwellMs: 700,
  typeDwellMs: 500,
  typeCharMs: 70,
  focusDwellMs: 900,
  cutLookMs: 400,
}

export function normalizePace(value) {
  const pace = Number(value)
  return Number.isFinite(pace) && pace > 0 ? pace : 1
}

export function travelMs(distancePx, pace = 1) {
  const p = normalizePace(pace)
  const raw = PACING.travelBaseMs + PACING.travelMsPerPx * Math.max(0, distancePx)
  const clamped = Math.min(PACING.travelMaxMs, Math.max(PACING.travelMinMs, raw))
  return Math.round(clamped * p)
}

export function pacedMs(key, pace = 1) {
  return Math.round(PACING[key] * normalizePace(pace))
}
