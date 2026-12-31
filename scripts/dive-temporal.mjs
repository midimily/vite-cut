// T09. Private labels remain separate from the shuffled, content-addressed test inputs.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { parseArgs } from 'node:util';

const forms = ['forward', 'reverse', 'truncated', 'absent'];
const id = v => typeof v === 'string' && /^[a-zA-Z0-9_.-]{1,80}$/.test(v);
const sha = v => typeof v === 'string' && /^[a-f0-9]{64}$/.test(v);
const natural = n => Number.isSafeInteger(n) && n >= 0;
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const checked = Symbol('local media verification');

function order(actions, form) {
  switch (form) {
    case 'forward': return actions;
    case 'reverse': return [...actions].reverse();
    case 'truncated': return actions.slice(0, 1);
    case 'absent': return [];
  }
}

export function temporalPlan(labels) {
  const { v, seed, source, annotationVersion, annotatorId, reviewerId, groups } = labels;
  assert.ok(v === 1 && natural(seed) && seed <= 0xffffffff && id(annotationVersion));
  assert.ok(source === 'real' || source === 'synthetic');
  assert.ok(id(annotatorId) && id(reviewerId) && reviewerId.toLowerCase() !== annotatorId.toLowerCase());
  assert.ok(Array.isArray(groups) && groups.length > 0);
  const used = new Set(), ids = new Set(), samples = [], privateKey = [];
  for (const group of groups) {
    const { actions, variants } = group;
    assert.ok(id(group.id) && !ids.has(group.id));
    ids.add(group.id);
    assert.ok(Array.isArray(actions) && actions.length === 2 && actions[0] !== actions[1] && actions.every(id));
    assert.deepEqual(Object.keys(variants).sort(), [...forms].sort());
    for (const form of forms) {
      const { durationUs, sha256, intervalsUs } = variants[form];
      assert.ok(sha(sha256) && !used.has(sha256), 'each clip needs a distinct SHA-256');
      used.add(sha256);
      assert.ok(natural(durationUs) && durationUs > 0);
      assert.ok(Array.isArray(intervalsUs) && intervalsUs.length === order(actions, form).length);
      let last = 0;
      for (const pair of intervalsUs) {
        assert.ok(Array.isArray(pair) && pair.length === 2 && pair.every(natural));
        assert.ok(last <= pair[0] && pair[0] < pair[1] && pair[1] <= durationUs);
        last = pair[1];
      }
      samples.push({ sha256, durationUs, actions });
      privateKey.push([group.id, form, sha256, intervalsUs]);
    }
  }
  // The public plan exposes neither filenames nor the group/variant corresponding to each clip.
  const ranks = new Map(samples.map(s => [s.sha256, digest([seed, s.sha256])]));
  samples.sort((a, b) => ranks.get(a.sha256) < ranks.get(b.sha256) ? -1 : 1);
  const annotationSha256 = digest([annotatorId, reviewerId, privateKey]);
  const inputs = { v, source, seed, annotationVersion, annotationSha256, samples };
  const inputSha256 = digest(inputs);
  const template = { v, inputSha256, selectorId: null, modelSha256: null,
    records: samples.map(({ sha256 }) => ({ sha256, status: 'missing', events: [] })) };
  return { inputs: { ...inputs, inputSha256 }, template };
}

export async function verifyMedia(sample, root) {
  const { file, sha256, durationUs } = sample;
  assert.ok(typeof file === 'string' && !isAbsolute(file) && /\.(mov|mp4|m4v)$/i.test(file), 'invalid media path');
  const folder = realpathSync(root), path = resolve(folder, file);
  assert.ok(!relative(folder, path).startsWith('..') && realpathSync(path) === path &&
    lstatSync(path).isFile(), 'invalid media path');
  const hash = createHash('sha256');
  for await (const block of createReadStream(path)) hash.update(block);
  assert.ok(hash.digest('hex') === sha256, 'media digest mismatch');
  // Force local ISO-BMFF input. Never treat annotations as a playlist or network URL.
  const probe = JSON.parse(execFileSync(process.env.FFPROBE || 'ffprobe', [
    '-v', 'error', '-protocol_whitelist', 'file', '-f', 'mov', '-select_streams', 'v:0',
    '-show_entries', 'stream=codec_type,duration:stream_disposition=attached_pic', '-of', 'json', path,
  ], { timeout: 30_000, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }));
  const video = probe.streams?.[0];
  assert.ok(video?.codec_type === 'video' && video.disposition?.attached_pic === 0 &&
    Math.abs(Math.round(Number(video.duration) * 1_000_000) - durationUs) <= 1, 'video duration mismatch');
}

export function temporalVerdict({ groups, hasToast, verified, matched, measured }) {
  if (!measured) return 'untested';
  if (!verified || groups < 50 || !hasToast) return 'insufficient_evidence';
  return 100 * matched >= 85 * groups * forms.length ? 'passed' : 'failed';
}

function failure(row, expected, intervals) {
  if (!row || row.status === 'missing') return 'missing';
  if (row.status !== 'answered') return row.status;
  const events = row.events;
  if (events.length > expected.length) return 'invented';
  if (events.length < expected.length || events.some((e, i) => e.action !== expected[i])) return 'order';
  if (events.some((e, i) => e.atUs < intervals[i][0] || e.atUs >= intervals[i][1])) return 'evidence';
  return null;
}

export function scoreTemporal(labels, results, proof) {
  const { inputs } = temporalPlan(labels);
  const { records, selectorId, modelSha256, inputSha256 } = results;
  assert.ok(results.v === 1 && inputSha256 === inputs.inputSha256, 'answer set is stale');
  assert.ok(Array.isArray(records) && records.length <= inputs.samples.length);
  if (selectorId !== null || modelSha256 !== null || records.some(r => r.status !== 'missing')) {
    assert.ok(sha(modelSha256) && id(selectorId) &&
      [labels.annotatorId, labels.reviewerId].every(v => v.toLowerCase() !== selectorId.toLowerCase()),
      'model selection and independent review must be separate');
  }
  const samples = new Map(inputs.samples.map(s => [s.sha256, s]));
  const answers = new Map();
  for (const row of records) {
    const sample = samples.get(row.sha256);
    assert.ok(sample && !answers.has(row.sha256), 'unknown or duplicate clip');
    assert.deepEqual(Object.keys(row).sort(), ['events', 'sha256', 'status']);
    assert.ok(['answered', 'missing', 'timeout', 'failed'].includes(row.status));
    assert.ok(Array.isArray(row.events) && (row.status === 'answered' || !row.events.length));
    for (const event of row.events) {
      assert.deepEqual(Object.keys(event).sort(), ['action', 'atUs']);
      assert.ok(id(event.action) && natural(event.atUs) && event.atUs < sample.durationUs);
    }
    answers.set(row.sha256, row);
  }
  const groups = labels.groups.length;
  const variants = Object.fromEntries(forms.map(form => [form, { total: groups, matched: 0, missing: 0 }]));
  const failures = { missing: 0, timeout: 0, failed: 0, invented: 0, order: 0, evidence: 0 };
  let matched = 0, completeGroups = 0, hasToast = false;
  for (const group of labels.groups) {
    if (group.actions[0] === 'raise_cup' && group.actions[1] === 'respond') hasToast = true;
    let hits = 0;
    for (const form of forms) {
      const { sha256, intervalsUs } = group.variants[form];
      const reason = failure(answers.get(sha256), order(group.actions, form), intervalsUs);
      if (reason) {
        failures[reason]++;
        if (reason === 'missing') variants[form].missing++;
      } else {
        hits++;
        matched++;
        variants[form].matched++;
      }
    }
    if (hits === forms.length) completeGroups++;
  }
  const total = inputs.samples.length, measured = total - failures.missing;
  const verified = proof === checked && labels.source === 'real';
  const status = labels.source === 'synthetic' ? 'calibration_only'
    : temporalVerdict({ groups, matched, hasToast, measured, verified });
  return { v: 1, suite: 'T09', seed: labels.seed, annotationVersion: labels.annotationVersion,
    inputSha256, modelSha256, status, qualified: ['passed', 'failed'].includes(status) ? status === 'passed' : null,
    groups, completeGroups, hasToast, filesVerified: verified, total, measured, matched, missing: failures.missing,
    accuracy: measured ? matched / total : null, variants, failures };
}

// Four synthetic colour traces. These test the scorer without reading media or invoking a model.
export function calibration() {
  const actions = ['red', 'blue'], variants = {}, records = [];
  for (const form of forms) {
    const trace = order(actions, form);
    const sha256 = digest({ trace, stepUs: 1_000_000 });
    const intervalsUs = trace.map((_, i) => [i * 1_000_000, i * 1_000_000 + 500_000]);
    variants[form] = { sha256, durationUs: 2_000_000, intervalsUs };
    records.push({ sha256, status: 'answered', events: trace.map((action, i) => ({ action, atUs: intervalsUs[i][0] })) });
  }
  const labels = { v: 1, source: 'synthetic', seed: 20261231, annotationVersion: 'colour-v1',
    annotatorId: 'fixture-generator', reviewerId: 'fixture-checker', groups: [{ id: 'colours', actions, variants }] };
  const { template } = temporalPlan(labels);
  const results = { ...template, records, selectorId: 'fixture-runner', modelSha256: digest('no-model') };
  return { labels, results };
}

async function main() {
  const { values } = parseArgs({ options: { calibration: { type: 'boolean' }, annotations: { type: 'string' },
    'media-root': { type: 'string' }, results: { type: 'string' } } });
  const read = path => JSON.parse(readFileSync(path, 'utf8'));
  let labels, results, proof;
  if (values.calibration) {
    assert.equal(Object.keys(values).length, 1);
    ({ labels, results } = calibration());
  } else {
    assert.ok(values.annotations && values['media-root']);
    labels = read(values.annotations);
    assert.equal(labels.source, 'real');
    temporalPlan(labels);
    for (const group of labels.groups) {
      for (const form of forms) await verifyMedia(group.variants[form], values['media-root']);
    }
    proof = checked;
    if (values.results) results = read(values.results);
  }
  const { inputs, template } = temporalPlan(labels);
  const summary = scoreTemporal(labels, results ?? template, proof);
  const base = resolve(import.meta.dirname, '../.local/runs');
  mkdirSync(base, { recursive: true });
  const folder = mkdtempSync(join(base, 'dive-temporal-'));
  const outputs = { inputs, 'results-template': template, summary };
  if (values.calibration) Object.assign(outputs, { 'calibration-annotations': labels, 'calibration-results': results });
  for (const [name, value] of Object.entries(outputs)) {
    writeFileSync(join(folder, name + '.json'), JSON.stringify(value, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
  }
  console.log('T09', summary.status, summary.matched + '/' + summary.total, '漏测', summary.missing);
  console.log(join(folder, 'summary.json'));
  if (summary.status === 'failed') process.exitCode = 1;
}

if (import.meta.main) main().catch(() => {
  console.error('T09 输入无效。请使用 --calibration，或核对 --annotations、--media-root、ffprobe 与 --results。');
  process.exitCode = 1;
});
