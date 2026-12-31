import assert from 'node:assert/strict';
import test from 'node:test';
import baseline from './fixtures/dive/baseline.json' with { type: 'json' };
import cuts from './fixtures/dive/cuts.json' with { type: 'json' };
import replay from './fixtures/dive/replay.json' with { type: 'json' };
import visual from './fixtures/dive/visual.json' with { type: 'json' };
import { countCases, publicReport } from './mac/dive.mjs';

test('Dive replay evidence corresponds to the native calibration', () => {
  const { expected } = baseline;
  assert.equal(cuts.fingerprint, baseline.inputs.dialogue);
  const byKind = kind => cuts.events.filter(e => e.kind === kind);
  assert.deepEqual(byKind('shot').map(e => e.sourceUs), expected.cutsUs);
  assert.deepEqual(byKind('speech').map(e => [e.sourceUs, e.endUs]), expected.speechUs);
  assert.deepEqual(byKind('coverage').map(e => [e.sourceUs, e.endUs]), [[0, expected.durationUs]]);
  assert.deepEqual(cuts.lock.frames, expected.lockFrames);
  assert.deepEqual([cuts.expected.frame], expected.safeFrames);
  assert.deepEqual(cuts.expected.previewFrames, expected.pictures.slice(-2).map(({ pts: [n, d] }) => n * 30 / d));
  for (const { requestedUs, pts } of expected.vfr) {
    assert.deepEqual(cuts.vfr.queries.find(q => q.atUs === requestedUs).expected, pts);
  }
});

test('Dive timed events and the generated picture sequence describe the same flash', () => {
  const [start, end, replacement] = replay.events;
  assert.equal(start.text, visual.text);
  assert.equal(end.appearedId, start.id);
  assert.deepEqual(replay.events.map(e => e.seq),
    [visual.demoStart, visual.demoStart + visual.demoDuration, visual.sceneFrame]);
  for (const e of [start, end, replacement]) assert.equal(e.monoUs, Math.round(e.seq * 1e6 / visual.fps));
  assert.deepEqual(start.rect.map((x, i) => Math.round(x * (i % 2 ? visual.height : visual.width))), visual.rect);
});

test('Dive reports keep skipped OCR separate and only publish counts', () => {
  const rows = [{ id: 'positive', status: 'passed' }, { id: 'skip', status: 'untested' },
    { id: 'negative', status: 'failed', reason: 'unexpected', text: 'private' }];
  const counts = countCases(rows);
  assert.deepEqual(counts, { total: 3, passed: 1, failed: 1, untested: 1 });
  assert.throws(() => countCases([rows[0], rows[0]]));
  assert.throws(() => countCases([]));
  assert.throws(() => countCases([{ id: 'missing' }]));
  const output = publicReport({ mock: { ...counts, text: 'private', cases: rows } });
  assert.match(output, /mock.*3.*1.*1.*1/);
  assert.doesNotMatch(output, /private|unexpected|negative/);
});
