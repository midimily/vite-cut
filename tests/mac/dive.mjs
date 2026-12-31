import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { cpus, totalmem } from 'node:os';
import { basename, join, relative } from 'node:path';
import { sha256 } from '../e2e/media.mjs';

const sources = ['Types', 'Replay', 'Memory', 'Cut', 'Delta', 'OCR'];
const tests = ['DiveSmoke', 'DiveCutSmoke', 'DiveVisualSmoke'];
const inputs = ['baseline', 'cuts', 'replay', 'visual'];
const slug = /^[A-Za-z0-9_.-]{1,100}$/;

export function countCases(rows) {
  assert.ok(Array.isArray(rows) && rows.length);
  const ids = new Set();
  const counts = { total: rows.length, passed: 0, failed: 0, untested: 0 };
  for (const { id, status } of rows) {
    assert.ok(typeof id === 'string' && slug.test(id) && !ids.has(id));
    ids.add(id);
    assert.ok(['passed', 'failed', 'untested'].includes(status));
    counts[status]++;
  }
  return counts;
}

// No machine info, case payloads, screenshots or recognized text in CI summaries.
export function publicReport(groups) {
  return ['| Dive | 样本 | 通过 | 失败 | 未测 |', '|---|---:|---:|---:|---:|',
    ...Object.entries(groups).map(([name, { total, passed, failed, untested }]) =>
      `| ${name} | ${total} | ${passed} | ${failed} | ${untested} |`), ''].join('\n');
}

export function runDive(root, vision) {
  const runs = join(root, '.local/runs');
  mkdirSync(runs, { recursive: true });
  const dir = mkdtempSync(join(runs, 'dive-'));
  const fixtures = join(root, 'tests/fixtures/dive');
  const binary = join(dir, 'DiveSmoke');
  const swift = [
    ...sources.map(n => join(root, 'apps/desktop/mac/Sources', 'Dive' + n + '.swift')),
    ...tests.map(n => join(root, 'tests/mac', n + '.swift')),
  ];
  const report = {
    v: 1, suite: 'dive-replay-v1', runId: basename(dir), visionRequested: vision,
    system: { platform: process.platform, arch: process.arch, chip: cpus()[0]?.model,
      memoryBytes: totalmem(), node: process.version },
    timingsMs: {}, groups: {},
  };
  const failures = [];
  const write = (name, value) => writeFileSync(join(dir, name + '.json'), JSON.stringify(value, null, 2) + '\n');
  let stage = 'inputs';
  const start = performance.now();
  try {
    report.system.macOS = execFileSync('sw_vers', ['-productVersion'], { encoding: 'utf8' }).trim();
    report.system.swift = execFileSync('xcrun', ['swiftc', '--version'],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
    const model = spawnSync('sysctl', ['-n', 'hw.model'], { encoding: 'utf8' });
    report.system.model = model.status === 0 ? model.stdout.trim() : 'unavailable';
    // Hash the generator as well as its parameters. No original video or app is required.
    const paths = [...inputs.map(n => join(fixtures, n + '.json')), ...swift];
    report.inputs = Object.fromEntries(paths.map(path => [relative(root, path), sha256(path)]));
    report.inputSha256 = createHash('sha256').update(JSON.stringify(report.inputs)).digest('hex');
    stage = 'compile';
    const compile = performance.now();
    execFileSync('xcrun', ['swiftc', '-swift-version', '5', '-parse-as-library', '-O',
      '-whole-module-optimization', '-module-cache-path', join(root, '.local/swift-cache'),
      ...swift, '-o', binary], { cwd: root, stdio: 'inherit', timeout: 180_000 });
    report.timingsMs.compile = Math.round(performance.now() - compile);
    report.binarySha256 = sha256(binary);
    stage = 'replay';
    const run = performance.now();
    const raw = execFileSync(binary, [fixtures, ...(vision ? ['--vision'] : [])], {
      cwd: root, encoding: 'utf8', timeout: 300_000, stdio: ['ignore', 'pipe', 'inherit'], maxBuffer: 8 << 20,
    });
    report.timingsMs.replay = Math.round(performance.now() - run);
    stage = 'validation';
    const results = JSON.parse(raw);
    const cases = [];
    for (const key of ['cuts', 'memory', 'visual']) {
      const { cases: rows, ...metrics } = results[key];
      countCases(rows);
      report[key] = metrics;
      for (const row of rows) {
        const group = key === 'visual' ? row.mode : key;
        if (key === 'visual') assert.ok(['mock', 'vision'].includes(group));
        cases.push({ ...row, group });
        if (row.status === 'failed') failures.push({ group, id: row.id,
          reason: slug.test(row.reason ?? '') ? row.reason : 'failed' });
      }
    }
    for (const group of ['cuts', 'memory', 'mock', 'vision']) {
      const rows = cases.filter(row => row.group === group);
      const counts = report.groups[group] = countCases(rows);
      if (group === 'mock' || group === 'vision') {
        assert.equal(rows.filter(row => row.durationFrames > 0).length, 150);
        assert.equal(rows.filter(row => row.durationFrames === 0).length, 4);
      }
      if (group === 'vision' && !vision) assert.equal(counts.untested, counts.total);
      else if (counts.untested) failures.push({ group, reason: 'requested_but_untested' });
    }
    report.counts = countCases(cases);
    write('cases', cases);
    const table = publicReport(report.groups);
    console.log(table);
    if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, table);
    if (!process.env.CI) {
      console.log(JSON.stringify({ normal: report.cuts.normal, locked: report.cuts.locked }));
      console.log(JSON.stringify({ visualHistory: report.memory.visualHistory, visibleAtEnd: report.memory.visibleAtEnd }));
    }
  } catch (error) {
    const reason = error.code === 'ETIMEDOUT' ? 'timeout' : 'run_error';
    failures.push({ group: stage, reason });
    console.error(`Dive ${stage} failed (${reason})`);
    if (!process.env.CI) console.error(error.message);
  }
  report.status = failures.length ? 'failed' : 'passed';
  report.timingsMs.total = Math.round(performance.now() - start);
  write('failures', failures);
  write('summary', report);
  console.log(relative(root, join(dir, 'summary.json')));
  return failures.length ? 1 : 0;
}
