import { describe, it } from 'node:test'
import assert from 'node:assert/strict'

import { computeMotionKeyframes, computeSchedule } from '../lib/build.mjs'
import { PACING, travelMs } from '../lib/pacing.mjs'
import { compressTimeline } from '../lib/record.mjs'

function motionFor(events, stepFrames = [[0, 300]]) {
  const timeline = {
    viewport: { width: 1440, height: 810 },
    viewportMode: 'desktop',
    fps: 30,
    steps: stepFrames.map(([startFrame, endFrame], i) => ({ id: `s${i + 1}`, startFrame, endFrame })),
    events,
  }
  const schedule = computeSchedule(timeline, null, 30)
  return computeMotionKeyframes(schedule, timeline, 'docs-16x9')
}

describe('human pacing of cursor and camera', () => {
  it('test_cursor_move_lasts_the_recorded_travel_and_ends_the_hover_before_the_click', () => {
    const { cursor, camera } = motionFor([
      { type: 'click', stepId: 's1', frame: 30, x: 200, y: 200, travelMs: 400, hoverMs: 220 },
      { type: 'click', stepId: 's1', frame: 90, x: 900, y: 500, travelMs: 800, hoverMs: 220 },
    ])

    const move = cursor[1]

    assert.equal(move.at, 3)
    assert.equal(move.moveEnd, 2.78)
    assert.equal(move.moveStart, 1.98)
    const pan = camera.find(k => k.at === move.moveEnd)
    assert.equal(pan.start, move.moveStart)
    assert.equal(Number((pan.start + pan.dur).toFixed(3)), move.moveEnd)
  })

  it('test_cursor_move_never_starts_before_the_previous_event', () => {
    const { cursor } = motionFor([
      { type: 'click', stepId: 's1', frame: 30, x: 200, y: 200, travelMs: 400, hoverMs: 220 },
      { type: 'click', stepId: 's1', frame: 45, x: 1200, y: 700, travelMs: 1100, hoverMs: 220 },
    ])

    assert.equal(cursor[1].moveStart, cursor[0].at)
    assert.ok(cursor[1].moveEnd <= cursor[1].at)
  })

  it('test_timeline_without_travel_data_keeps_the_old_cursor_and_camera_timing', () => {
    const { cursor, camera } = motionFor([
      { type: 'click', stepId: 's1', frame: 30, x: 200, y: 200 },
      { type: 'click', stepId: 's1', frame: 39, x: 900, y: 500 },
    ])

    assert.equal(cursor[1].moveEnd, cursor[1].at)
    assert.equal(Number((cursor[1].at - cursor[1].moveStart).toFixed(3)), 0.26)
    assert.equal(camera[1].at, 0.75)
    assert.equal(camera[1].start, 0.426)
    assert.equal(camera[1].dur, 0.72)
  })

  it('test_camera_pan_never_starts_before_the_previous_pan_has_landed', () => {
    const { camera } = motionFor([
      { type: 'click', stepId: 's1', frame: 30, x: 100, y: 100 },
      { type: 'click', stepId: 's1', frame: 40, x: 1300, y: 700 },
      { type: 'click', stepId: 's1', frame: 50, x: 100, y: 700 },
    ])

    for (let i = 1; i < camera.length; i++) {
      assert.ok(camera[i].start >= camera[i - 1].start + camera[i - 1].dur - 1e-9, `keyframe ${i} overlaps`)
    }
  })

  it('test_travel_time_grows_with_distance_and_stays_inside_its_bounds', () => {
    const near = travelMs(0)
    const mid = travelMs(600)
    const far = travelMs(5000)

    assert.equal(near, PACING.travelMinMs)
    assert.ok(mid > near && mid < far)
    assert.equal(far, PACING.travelMaxMs)
  })

  it('test_pace_multiplier_scales_travel_time', () => {
    assert.equal(travelMs(600, 2), travelMs(600) * 2)
    assert.equal(travelMs(600, 0.5), Math.round(travelMs(600) / 2))
  })

  it('test_compressed_timeline_carries_travel_and_hover_of_each_event', () => {
    const frames = [{ file: 'a.jpg', timestamp: 1000 }, { file: 'b.jpg', timestamp: 3000 }]
    const steps = [{ id: 's1', startedAt: 1000, endedAt: 3000 }]
    const events = [{ type: 'click', stepId: 's1', at: 2000, x: 10, y: 20, bbox: null, label: null, travelMs: 640, hoverMs: 220 }]

    const out = compressTimeline(frames, steps, events, [], 1000, 3000, 30)

    assert.equal(out.events[0].travelMs, 640)
    assert.equal(out.events[0].hoverMs, 220)
    assert.equal(out.events[0].at, 1)
  })
})
