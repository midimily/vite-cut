import assert from 'node:assert/strict';
import test from 'node:test';
import { compileGainPoints, validateAssetIndex, validateEditPlan } from '../packages/edit-plan/index.mjs';
import index from './fixtures/asset-index.json' with { type: 'json' };
import plan from './fixtures/edit-plan.json' with { type: 'json' };

const validate = candidate => validateEditPlan(candidate, index, { baseRevision: 0 });

test('replay covers exactly 900 frames of portrait video with two original audio clips', () => {
  assert.equal(validate(plan), plan);
  assert.deepEqual(plan.timeline, { width: 1080, height: 1920, fpsNum: 30, fpsDen: 1, durationFrames: 900 });
  assert.deepEqual(plan.decisions.map(d => [d.assetId, ...d.timelineFrames, d.keepSourceAudio]),
    [['A', 0, 450, true], ['B', 450, 900, true]]);
  assert.deepEqual(compileGainPoints(plan), [
    [0, 10 ** -0.2], [234, 10 ** -0.2], [240, 10 ** -0.8],
    [330, 10 ** -0.8], [345, 10 ** -0.2], [899, 10 ** -0.2],
  ]);
});

test('gain uses local frames and absolute dB when the bed starts late', () => {
  const shifted = structuredClone(plan);
  shifted.bgm.timelineFrames = [30, 900];
  shifted.bgm.sourceUs = [0, 29_000_000];
  shifted.bgm.bgmGainDb = [[30, 0], [240, -20], [899, 0]];
  assert.deepEqual(compileGainPoints(validate(shifted)), [[0, 1], [210, 0.1], [869, 1]]);
});

test('rounding to microseconds permits a single-frame trim', () => {
  const draft = structuredClone(plan);
  const [a, b] = draft.decisions;
  a.timelineFrames[1] = b.timelineFrames[0] = 451;
  a.sourceUs[1] = 15_033_333;
  b.sourceUs[1] = 14_966_667;
  validate(draft);
  b.sourceUs[1] += 2;
  assert.throws(() => validate(draft), /duration mismatch/);
});

test('index enforces unique references, a known time base and half-open event bounds', () => {
  for (const [mutate, error] of [
    [i => { i.timeBase = [1, 30]; }, /timeBase/],
    [i => { i.assets[0].id = 'B'; }, /duplicate ID/],
    [i => { i.assets[1].events[0].id = 'tone-A'; }, /duplicate ID/],
    [i => { i.assets[0].events[0].frameUs.push(11_000_000); }, /frameUs/],
    [i => { i.assets[1].events[0].facts = []; }, /facts/],
  ]) {
    const invalid = structuredClone(index);
    mutate(invalid);
    assert.throws(() => validateAssetIndex(invalid), error);
  }
});

test('rejects unrecognized operations, missing evidence, source overflow and track conflicts', () => {
  for (const [mutate, error] of [
    [p => { p.schemaVersion = 2; }, /schemaVersion/],
    [p => { p.decisions[0].path = 'unapproved.mp4'; }, /unsupported/],
    [p => { p.decisions[1].assetId = 'missing'; }, /assetId/],
    [p => { p.decisions[0].evidenceId = 'tone-B'; }, /evidenceId/],
    [p => { p.decisions[0].sourceUs[1] = 16_000_001; }, /sourceUs/],
    [p => { p.decisions[1].timelineFrames = [449, 899]; }, /overlap/],
    [p => { p.decisions.pop(); }, /incomplete/],
    [p => { p.timeline.fpsNum = 0; }, /timeline/],
    [p => { p.bgm.assetId = 'A'; }, /assetId/],
    [p => { p.lockedRanges.push([329, 400]); }, /overlapping/],
  ]) {
    const invalid = structuredClone(plan);
    mutate(invalid);
    assert.throws(() => validate(invalid), error);
  }
});

test('rejects a cited event that touches only the excluded end of a clip', () => {
  const draft = structuredClone(plan);
  draft.decisions[0].sourceUs = [0, 8_000_000];
  draft.decisions[0].timelineFrames = [0, 240];
  assert.throws(() => validate(draft), /evidenceId/);
});

test('rejects invalid gain points before compilation', () => {
  for (const points of [[], [[900, 0]], [[-1, 0]], [[0, NaN]], [[1, 0], [1, -4]], [[1.5, 0]], [[0, 9000]]]) {
    const draft = structuredClone(plan);
    draft.bgm.bgmGainDb = points;
    assert.throws(() => validate(draft), /bgmGainDb/);
  }
});

test('requires the host revision and the saved plan for modifications', () => {
  assert.throws(() => validateEditPlan(plan, index), /baseRevision/);
  assert.throws(() => validateEditPlan(plan, index, { baseRevision: 1 }), /baseRevision/);
  assert.throws(() => validateEditPlan({ ...plan, baseRevision: 1 }, index, { baseRevision: 1 }), /previousPlan/);
});

test('a revision cannot remove a lock or change the protected source, sound or interpolated gain', () => {
  const host = { baseRevision: 1, previousPlan: plan };
  const draft = { ...structuredClone(plan), baseRevision: 1 };
  for (const mutate of [
    p => { p.lockedRanges = []; },
    p => { p.decisions[0].sourceUs = [1_000_000, 16_000_000]; },
    p => { p.decisions[0].keepSourceAudio = false; },
    p => { p.bgm.bgmGainDb[3][1] = -4; }, // The key at 330 affects the ramp before it.
  ]) {
    const invalid = structuredClone(draft);
    mutate(invalid);
    assert.throws(() => validateEditPlan(invalid, index, host), /lockedRanges/);
  }
  const [a, b] = draft.decisions;
  a.timelineFrames[1] = b.timelineFrames[0] = 420;
  a.sourceUs[1] = 14_000_000;
  b.sourceUs[1] = 16_000_000;
  b.keepSourceAudio = false;
  draft.bgm.bgmGainDb[4][1] = -2;
  validateEditPlan(draft, index, host);
});
