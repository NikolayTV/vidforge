import { describe, it } from 'node:test'
import assert from 'node:assert/strict'

import { computeCaptionPosition, computeSchedule, generateHyperFramesHtml, computeMotionKeyframes, buildAllCues, LAYOUTS } from '../lib/build.mjs'
import { DEFAULT_BRAND } from '../lib/config.mjs'

describe('builder layout, retiming, safe-zone guard, and HyperFrames invariants', () => {
  it('test_caption_flips_to_top_when_active_element_sits_in_bottom_30_percent', () => {
    const bottomInput = [{ type: 'type', bbox: { x: 200, y: 610, width: 500, height: 60 } }]
    const upperButton = [{ type: 'click', bbox: { x: 200, y: 120, width: 140, height: 40 } }]

    const resBottom = computeCaptionPosition(bottomInput, 810)
    const resUpper = computeCaptionPosition(upperButton, 810)

    assert.equal(resBottom.position, 'top')
    assert.equal(resBottom.flipped, true)
    assert.equal(resUpper.position, 'bottom')
    assert.equal(resUpper.flipped, false)
  })

  it('test_longer_audio_extends_step_via_freeze_hold_and_shifts_subsequent_events', () => {
    const timeline = {
      viewport: { width: 1440, height: 810 },
      fps: 30,
      steps: [
        { id: 's1', startFrame: 0, endFrame: 60 },
        { id: 's2', startFrame: 60, endFrame: 120 },
      ],
      events: [
        { type: 'click', stepId: 's1', frame: 15, x: 400, y: 200, bbox: { x: 360, y: 180, width: 80, height: 40 } },
        { type: 'click', stepId: 's2', frame: 75, x: 500, y: 650, bbox: { x: 420, y: 630, width: 160, height: 50 } },
      ],
    }
    const audio = {
      steps: {
        s1: { id: 's1', duration: 3.5, words: [{ word: 'One', start: 0, end: 1 }] },
        s2: { id: 's2', duration: 1.0, words: [{ word: 'Two', start: 0, end: 1 }] },
      },
    }

    const schedule = computeSchedule(timeline, audio, 30)

    assert.ok(schedule.steps[0].holdFrames > 0)
    assert.equal(schedule.steps[1].outStartFrame, schedule.steps[0].outEndFrame)
    assert.equal(schedule.steps[1].events[0].outFrame, schedule.steps[1].outStartFrame + 15)
    assert.equal(schedule.steps[1].captionPosition, 'top')
  })

  it('test_generated_hyperframes_html_enforces_fromTo_video_id_and_both_layouts', () => {
    const timeline = {
      viewport: { width: 1440, height: 810 },
      viewportMode: 'desktop',
      fps: 30,
      steps: [{ id: 'intro', startFrame: 0, endFrame: 90 }],
      events: [{ type: 'click', stepId: 'intro', frame: 30, x: 600, y: 300, bbox: { x: 550, y: 280, width: 100, height: 40 } }],
    }
    const audio = {
      steps: { intro: { id: 'intro', duration: 2.5, words: [{ word: 'Hello', start: 0, end: 0.5 }, { word: 'world', start: 0.5, end: 1.0 }] } },
    }
    const schedule = computeSchedule(timeline, audio, 30)

    for (const layoutName of ['docs-16x9', 'social-9x16', 'raw-16x9']) {
      const cues = buildAllCues(schedule, layoutName)
      const motion = computeMotionKeyframes(schedule, timeline, layoutName)
      const html = generateHyperFramesHtml({
        layoutName,
        schedule,
        timeline,
        cues,
        motion,
        brand: DEFAULT_BRAND,
        title: 'Demo',
        subtitle: 'Sub',
        stepLabel: 'Step',
      })

      assert.ok(html.includes('data-composition-id="root"'))
      assert.ok(html.includes('<video id="plate"'))
      assert.ok(html.includes('<audio id="mix"'))
      assert.ok(html.includes("window.__timelines['root'] = tl"))
      assert.ok(html.includes('tl.fromTo('))
      assert.ok(!/\btl\.(to|set)\(/.test(html), `unexpected bare tl.to/tl.set in ${layoutName}`)
      if (layoutName === 'social-9x16') {
        assert.ok(html.includes('data-width="1080" data-height="1920"'))
      } else {
        assert.ok(html.includes('data-width="1920" data-height="1080"'))
      }
    }
    assert.equal(LAYOUTS['docs-16x9'].defaultBurnCaptions, false)
    assert.equal(LAYOUTS['docs-16x9'].defaultShowStepPill, false)
    assert.equal(LAYOUTS['social-9x16'].defaultBurnCaptions, true)
    assert.equal(LAYOUTS['social-9x16'].defaultShowStepPill, true)
  })

  it('test_docs_16x9_uses_exact_16x9_shell_and_no_yoyo_zoom_between_steps', () => {
    const timeline = {
      viewport: { width: 1440, height: 810 },
      viewportMode: 'desktop',
      fps: 30,
      steps: [
        { id: 's1', startFrame: 0, endFrame: 90 },
        { id: 's2', startFrame: 90, endFrame: 180 },
      ],
      events: [
        { type: 'click', stepId: 's1', frame: 20, x: 700, y: 300 },
        { type: 'click', stepId: 's2', frame: 110, x: 720, y: 420 },
      ],
    }
    const audio = {
      steps: {
        s1: { id: 's1', duration: 2.8, words: [{ word: 'One', start: 0, end: 1 }] },
        s2: { id: 's2', duration: 2.8, words: [{ word: 'Two', start: 0, end: 1 }] },
      },
    }

    const schedule = computeSchedule(timeline, audio, 30)
    const motion = computeMotionKeyframes(schedule, timeline, 'docs-16x9')
    const html = generateHyperFramesHtml({
      layoutName: 'docs-16x9',
      schedule,
      timeline,
      cues: [],
      motion,
      brand: DEFAULT_BRAND,
      title: 'Demo',
      subtitle: '',
      stepLabel: 'Step',
      burnCaptions: false,
    })

    const midZoomOuts = motion.camera.slice(1, -1).filter(k => k.scale === 1.0)
    assert.equal(midZoomOuts.length, 0)
    assert.equal(motion.camera.at(-1).scale, 1.0)
    assert.ok(html.includes('"shellW":1792,"shellH":1008'))
    assert.ok(!html.includes('id="step-pill-0"'))
    assert.ok(!html.includes('id="intro-card"'))
  })

  it('test_intro_step_renders_intro_card_overlay_in_docs_16x9_and_skips_intro_camera_motion', () => {
    const timeline = {
      viewport: { width: 1440, height: 810 },
      viewportMode: 'desktop',
      fps: 30,
      steps: [
        { id: 'intro', startFrame: 0, endFrame: 90 },
        { id: 'open', startFrame: 90, endFrame: 180 },
      ],
      events: [
        { type: 'focus', stepId: 'intro', frame: 10, x: 400, y: 200 },
        { type: 'click', stepId: 'open', frame: 110, x: 700, y: 300 },
      ],
    }
    const audio = {
      steps: {
        intro: { id: 'intro', duration: 3.0, words: [{ word: 'Intro', start: 0, end: 1 }] },
        open: { id: 'open', duration: 2.8, words: [{ word: 'Open', start: 0, end: 1 }] },
      },
    }

    const schedule = computeSchedule(timeline, audio, 30)
    const motion = computeMotionKeyframes(schedule, timeline, 'docs-16x9')
    const html = generateHyperFramesHtml({
      layoutName: 'docs-16x9',
      schedule,
      timeline,
      cues: [],
      motion,
      brand: DEFAULT_BRAND,
      title: 'Agent at deal stages',
      subtitle: 'Script, fields, and reminders',
      stepLabel: 'Step',
      burnCaptions: false,
    })

    assert.ok(html.includes('id="intro-card"'))
    assert.ok(html.includes('Agent at deal stages'))
    assert.ok(html.includes('"hasIntroCard":true'))
    assert.equal(motion.cursor.length, 1)
    assert.equal(motion.cursor[0].stepId, 'open')
  })
})
