import { describe, it } from 'node:test'
import assert from 'node:assert/strict'

import { fgrid, formatVttTime, snapSeconds, toFrames } from '../lib/fgrid.mjs'

describe('frame-grid truncation math', () => {
  it('test_frame_grid_truncates_instead_of_rounding_to_avoid_hyperframes_repeat_frame', () => {
    const t2 = fgrid(2, 30)
    const t1 = fgrid(1, 30)

    assert.equal(t2, 0.066666)
    assert.equal(t1, 0.033333)
    assert.equal(Math.floor(t2 * 30), 1)
    assert.equal(toFrames(0.067, 30), 2)
    assert.equal(snapSeconds(1.5, 30), 1.5)
  })

  it('test_vtt_time_formats_hours_minutes_seconds_and_millis', () => {
    assert.equal(formatVttTime(0), '00:00:00.000')
    assert.equal(formatVttTime(65.432), '00:01:05.432')
    assert.equal(formatVttTime(3661.005), '01:01:01.005')
  })
})
