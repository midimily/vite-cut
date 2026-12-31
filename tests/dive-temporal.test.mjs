import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { calibration, temporalPlan, scoreTemporal, temporalVerdict, verifyMedia } from '../scripts/dive-temporal.mjs';

test('T09 calibration never qualifies, and the public plan hides keys and private paths', () => {
  const { labels, results } = calibration();
  const { inputs, template } = temporalPlan(labels);
  assert.deepEqual(temporalPlan(labels).inputs, inputs);
  assert.equal(inputs.samples.length, 4);
  assert.equal(template.records.length, 4);
  assert.ok(template.records.every(r => r.status === 'missing' && r.events.length === 0));
  assert.doesNotMatch(JSON.stringify({ inputs, template }), /intervalsUs|forward|reverse|truncated|absent|annotator|reviewer|\.mov/);
  const report = scoreTemporal(labels, results);
  assert.equal(report.status, 'calibration_only');
  assert.equal(report.matched, 4);
  assert.equal(report.qualified, null);
  assert.equal(report.completeGroups, 1);
});

test('T09 requires the exact event order and evidence inside each half-open interval', () => {
  const { labels, results } = calibration();
  const forward = labels.groups[0].variants.forward;
  const row = results.records.find(r => r.sha256 === forward.sha256);
  row.events[0].atUs = forward.intervalsUs[0][0];
  row.events[1].atUs = forward.intervalsUs[1][1] - 1;
  assert.equal(scoreTemporal(labels, results).matched, 4);
  row.events[0].atUs = forward.intervalsUs[0][1];
  assert.equal(scoreTemporal(labels, results).failures.evidence, 1);
  row.events[0].atUs = forward.intervalsUs[0][0];
  row.events.reverse();
  assert.equal(scoreTemporal(labels, results).failures.order, 1);
});

test('T09 negative and truncated clips cannot earn credit for invented endings', () => {
  const { labels, results } = calibration();
  for (const name of ['truncated', 'absent']) {
    const variant = labels.groups[0].variants[name];
    results.records.find(r => r.sha256 === variant.sha256).events.push({ action: 'blue', atUs: 1500000 });
  }
  const report = scoreTemporal(labels, results);
  assert.equal(report.matched, 2);
  assert.equal(report.completeGroups, 0);
  assert.equal(report.failures.invented, 2);
  assert.equal(report.variants.reverse.matched, 1);
});

test('T09 omissions, timeouts and failures stay in the original denominator', () => {
  const { labels, results } = calibration();
  const empty = scoreTemporal(labels, temporalPlan(labels).template);
  assert.equal(empty.missing, 4);
  assert.equal(empty.matched, 0);
  results.records.pop();
  results.records[0].status = 'timeout';
  results.records[1].status = 'failed';
  results.records[0].events = results.records[1].events = [];
  const report = scoreTemporal(labels, results);
  assert.equal(report.total, 4);
  assert.equal(report.missing, 1);
  assert.equal(report.failures.timeout, 1);
  assert.equal(report.failures.failed, 1);
  assert.equal(report.accuracy, 0.25);
});

test('T09 rejects stale corpora, duplicate evidence, unblinded roles and malformed labels', () => {
  for (const change of [
    (l, r) => { r.selectorId = l.reviewerId.toUpperCase(); },
    (l, r) => { r.selectorId = l.annotatorId; },
    l => { l.reviewerId = l.annotatorId; },
    l => { l.annotationVersion = 'changed'; },
    l => { l.seed++; },
    l => { l.groups[0].variants.forward.intervalsUs[0][1]--; },
    l => { delete l.groups[0].variants.truncated; },
    l => { l.groups[0].variants.absent.sha256 = l.groups[0].variants.forward.sha256; },
    l => { l.groups[0].variants.forward.intervalsUs[1][0] = 0; },
    (l, r) => { r.records[0].sha256 = '0'.repeat(64); },
    (l, r) => { r.records[1] = r.records[0]; },
    (l, r) => { r.records[0].events = [{ action: 'red', atUs: -1 }]; },
    (l, r) => { r.modelSha256 = 'unversioned'; },
  ]) {
    const { labels, results } = calibration();
    change(labels, results);
    assert.throws(() => scoreTemporal(labels, results));
  }
});

test('T09 gate arithmetic requires sufficient verified groups and the cup / response pair', () => {
  // Boundary arithmetic only. No demonstration data is represented as a real evaluation.
  const counts = { groups: 50, matched: 170, hasToast: true, verified: true, measured: 200 };
  assert.equal(temporalVerdict(counts), 'passed');
  assert.equal(temporalVerdict({ ...counts, matched: 169 }), 'failed');
  assert.equal(temporalVerdict({ ...counts, measured: 0, matched: 0 }), 'untested');
  for (const overrides of [{ groups: 49 }, { hasToast: false }, { verified: false }]) {
    assert.equal(temporalVerdict({ ...counts, ...overrides }), 'insufficient_evidence');
  }
});

test('T09 media check rejects tampered bytes before probing a video', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'dive-temporal-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, 'fixture.mov'), 'not video');
  const { labels } = calibration();
  const sample = labels.groups[0].variants.forward;
  await assert.rejects(verifyMedia({ ...sample, file: 'fixture.mov' }, dir), /digest/);
  await assert.rejects(verifyMedia({ ...sample, file: '../fixture.mov' }, dir), /path/);
});
