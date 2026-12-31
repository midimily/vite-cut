// VD-00. Only the two pinned calibration files may produce local evidence.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFileSync, lstatSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { cpus, release } from 'node:os';
import { join, resolve } from 'node:path';
import { platform, verifyNative } from '../../packages/concat-adapter/native.mjs';
import lock from '../../upstreams.lock.json' with { type: 'json' };
import baseline from '../fixtures/dive/baseline.json' with { type: 'json' };
import { sha256 } from '../e2e/media.mjs';

const root = resolve(import.meta.dirname, '../..');
const runs = join(root, '.local/runs');
mkdirSync(runs, { recursive: true });
const dir = mkdtempSync(join(runs, 'dive-baseline-'));
const work = mkdtempSync(join(dir, 'worker-'));
const options = {
  cwd: work, env: { HOME: work, TMPDIR: work, LANG: 'en_US.UTF-8' },
  encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 30_000,
};
const { commit, localHint } = lock.sources.concat;
const report = {
  v: 1, suite: 'VD-00', fixture: baseline.fixture, platform, kernel: release(),
  cpu: cpus()[0]?.model, node: process.version, concat: commit, inputs: {}, elapsedMs: {},
};
let stage = 'verify';
function timed(id, run) {
  stage = id;
  const start = performance.now();
  try {
    return run();
  } finally {
    report.elapsedMs[id] = Math.round(performance.now() - start);
  }
}

try {
  assert.equal(baseline.v, report.v);
  assert.equal(commit, baseline.reference.concat);
  const worker = timed('verify', () => verifyNative(join(root, '.local/analysis'), 'analysis'));
  report.worker = timed('version', () => execFileSync(worker.binary, ['--version'], options).trim());
  report.binarySha256 = worker.binarySha256;
  assert.equal(report.worker, worker.version);
  assert.equal(report.worker, baseline.reference.worker);
  // A local rebuild can have a different binary digest. verifyNative checks it
  // against the local manifest. Only the inputs and semantic outputs are golden.
  timed('stage', () => {
    const source = join(root, '.local/analysis-fixture/dialogue.mov');
    const stat = lstatSync(source, { throwIfNoEntry: false });
    assert.ok(stat?.isFile() && stat.size < 8 * 1024 * 1024, '缺少有效校准片，可先运行 npm run test:analysis');
    const clip = join(work, 'input.mov');
    copyFileSync(source, clip);
    report.inputs.dialogue = sha256(clip);
    assert.equal(report.inputs.dialogue, baseline.inputs.dialogue,
      '校准片摘要与锁定样本不符，请核对 Tingting 语音及 FFmpeg 版本。纯合成回放可用 npm run test:dive');
    const vfr = join(work, 'input.mp4');
    const cwd = process.env.CONCAT_ROOT ?? resolve(root, localHint);
    const blob = execFileSync('git', ['cat-file', 'blob',
      commit + ':src/crates/concat-media/fixtures/vfr-still-screen.mp4'], {
      cwd, env: { ...process.env, GIT_NO_LAZY_FETCH: '1' }, timeout: 30_000, maxBuffer: 32 * 1024 * 1024,
    });
    writeFileSync(vfr, blob, { flag: 'wx' });
    report.inputs.vfr = sha256(vfr);
    assert.equal(report.inputs.vfr, baseline.inputs.vfr);
  });

  function analyze(action, ext, ...args) {
    const raw = execFileSync(worker.binary, [action, ext, 'base', ...args], options);
    const packet = JSON.parse(raw.trim().split('\n').at(-1));
    assert.equal(packet.event, 'result');
    assert.equal(packet.data.result.status, 'completed');
    return packet.data.result;
  }
  const shots = timed('shots', () => analyze('shots', 'mov'));
  const vad = timed('vad', () => analyze('vad', 'mov'));
  const { durationUs, speechUs } = vad;
  assert.equal(durationUs, shots.durationUs);
  const cutsUs = shots.cuts.map(cut => cut.atUs);
  const safeFrames = cutsUs.filter(t => !speechUs.some(([a, b]) => a <= t && t < b))
    .map(t => Math.round(t * 30 / 1_000_000));
  const lockFrames = [165, 195];
  const protectedSafeFrames = safeFrames.filter(f => f < lockFrames[0] || f >= lockFrames[1]);
  assert.deepEqual(safeFrames, baseline.expected.safeFrames);

  function picture(ext, requestedUs, id) {
    return timed(id, () => {
      const { atUs, pts } = analyze('picture', ext, String(requestedUs));
      // Consume each file before the next create_new in the same directory.
      renameSync(join(work, 'evidence.jpg'), join(work, id + '.jpg'));
      return { requestedUs, atUs, pts };
    });
  }
  const [cut] = safeFrames;
  const pictures = [picture('mov', 3033333, 'probe'),
    ...[cut - 1, cut].map(f => picture('mov', Math.round(f * 1_000_000 / 30), 'frame-' + f))];
  const vfr = [picture('mp4', 1000000, 'held'), picture('mp4', 2000000, 'changed')];
  // The current decoder can reject a seek just before a transition. Report
  // this separately from the two required reads. Never substitute a later PTS.
  const requestedUs = 1999999;
  try {
    const probe = picture('mp4', requestedUs, 'boundary');
    assert.deepEqual(probe.pts, [4, 15]);
    assert.equal(probe.atUs, 266667);
    report.vfrBoundary = { status: 'completed', ...probe };
  } catch (error) {
    if (error.status !== 1 || !error.stdout?.includes('"message":"seek advanced past evidence"')) throw error;
    report.vfrBoundary = { status: 'unavailable', requestedUs, reason: 'seek_advanced_past_evidence' };
  }
  report.actual = { durationUs, cutsUs, speechUs, safeFrames, lockFrames, protectedSafeFrames, pictures, vfr };
  timed('check', () => {
    assert.deepEqual(report.actual, baseline.expected);
    assert.notEqual(sha256(join(work, 'held.jpg')), sha256(join(work, 'changed.jpg')));
    report.frameSha256 = {};
    for (const f of [cut - 1, cut]) {
      const name = 'frame-' + f + '.jpg';
      report.frameSha256[f] = sha256(join(work, name));
      renameSync(join(work, name), join(dir, name));
    }
    assert.notEqual(report.frameSha256[cut - 1], report.frameSha256[cut]);
  });
  report.status = 'passed';
  console.log('VD-00', JSON.stringify(report.actual));
  console.log('VFR 附加边界探针', report.vfrBoundary);
} catch (error) {
  report.status = 'failed';
  report.failure = { stage, code: error.code ?? 'invalid_result' };
  throw error;
} finally {
  rmSync(work, { recursive: true, force: true });
  const summary = join(dir, 'summary.json');
  writeFileSync(summary, JSON.stringify(report, null, 2) + '\n', { flag: 'wx' });
  console.log(summary);
}
