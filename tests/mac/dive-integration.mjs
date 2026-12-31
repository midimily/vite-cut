// VD-03 ... VD-08. Exercise only signed local workers and fixed synthetic sources.
// No desktop, microphone or accessibility grants are requested by this command.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, writeFileSync,
} from 'node:fs';
import { cpus, release, totalmem } from 'node:os';
import { basename, join, relative, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { platform, verifyNative } from '../../packages/concat-adapter/native.mjs';
import { checkModel } from '../../scripts/whisper.mjs';
import lock from '../../upstreams.lock.json' with { type: 'json' };
import baseline from '../fixtures/dive/baseline.json' with { type: 'json' };
import { sha256 } from '../e2e/media.mjs';
import { countCases } from './dive.mjs';

const { values } = parseArgs({ options: { 'stress-seconds': { type: 'string' } } });
const seconds = Number(values['stress-seconds'] ?? 0);
if ('stress-seconds' in values && !(Number.isInteger(seconds) && seconds >= 10 && seconds <= 7200))
  throw new Error('--stress-seconds 需要 10 到 7200 之间的整数');

const root = resolve(import.meta.dirname, '../..');
const app = join(root, 'artifacts/mac/0.5.0-dive/vite-cut.app');
const resources = join(app, 'Contents/Resources');
const sources = join(root, 'apps/desktop/mac/Sources');
const runs = join(root, '.local/runs');
mkdirSync(runs, { recursive: true });
const dir = mkdtempSync(join(runs, 'dive-integration-'));
const system = { platform, kernel: release(), node: process.version, cpu: cpus()[0]?.model, memoryBytes: totalmem() };
const report = { v: 1, suite: 'dive-integration', runId: basename(dir), system, binaries: {}, inputs: {},
  groups: {}, untested: ['live-window', 'microphone', 'desktop-input', 'T09', 'Skydive'] };
const elapsed = start => Math.round(performance.now() - start);
const run = (cmd, args, options = {}) => execFileSync(cmd, args, {
  cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 60_000, maxBuffer: 8 << 20, ...options,
});
const json = file => JSON.parse(readFileSync(file, 'utf8'));
const verifySignature = file => run('codesign', ['--verify', '--deep', '--strict', file]);
const start = performance.now();

async function verify() {
  verifySignature(app);
  assert.equal(run('plutil', ['-extract', 'ViteDiveDevelopment', 'raw', '-o', '-',
    join(app, 'Contents/Info.plist')]).trim(), 'true');
  report.binaries.app = sha256(join(app, 'Contents/MacOS/vite-cut'));
  for (const name of ['engine', 'analysis']) {
    const { binary, version, binarySha256 } = verifyNative(join(resources, name), name);
    verifySignature(binary);
    assert.equal(run(binary, ['--version']).trim(), version);
    report.binaries[name] = { version, binarySha256 };
  }
  const model = join(resources, 'dive-model/vite-dive-model');
  const manifest = json(join(resources, 'dive-model/manifest.json'));
  verifySignature(model);
  assert.equal(manifest.version, 'vite-dive-model 1');
  assert.equal(sha256(model), manifest.binarySha256);
  for (const name of ['native/dive-model/Model.swift', 'apps/desktop/mac/Sources/DiveModel.swift', 'scripts/build-dive-model.mjs'])
    assert.equal(sha256(join(root, name)), manifest.inputs[name]);
  assert.equal(run(model, ['--version']).trim(), manifest.version);
  if (manifest.whisperSha256) {
    assert.equal(manifest.speech.source, lock.sources.concat.commit);
    const weights = join(resources, 'ggml-base.bin');
    await checkModel(weights, 'base');
    assert.equal(sha256(weights), manifest.whisperSha256);
  }
  report.binaries.model = { version: manifest.version, binarySha256: manifest.binarySha256, whisperSha256: manifest.whisperSha256 };
  report.signature = 'verified';
}

const dialogue = join(dir, 'dialogue.mov'), vfr = join(dir, 'vfr.mp4');
function fixture(name, target, expected) {
  const file = join(root, '.local/analysis-fixture', name);
  const info = lstatSync(file);
  assert.ok(info.isFile() && info.size < (8 << 20));
  copyFileSync(file, target);
  const hash = sha256(target);
  assert.equal(hash, expected);
  report.inputs[name] = hash;
}

function fixtures() {
  fixture('dialogue.mov', dialogue, baseline.inputs.dialogue);
  fixture('clock.wav', join(dir, 'clock.wav'), 'e9f4e3e7db8688b0e84ba85cdfe57e45b609c570f4c5dad240ffc665d753af4f');
  const { commit, localHint } = lock.sources.concat;
  const blob = run('git', ['cat-file', 'blob', commit + ':src/crates/concat-media/fixtures/vfr-still-screen.mp4'], {
    cwd: process.env.CONCAT_ROOT ?? resolve(root, localHint), env: { ...process.env, GIT_NO_LAZY_FETCH: '1' }, encoding: null,
  });
  writeFileSync(vfr, blob, { flag: 'wx' });
  report.inputs.vfr = sha256(vfr);
  assert.equal(report.inputs.vfr, baseline.inputs.vfr);
}

// Use the app's verified analysis process and the exact VD-00 picture requests.
function modelInputs(work) {
  const originals = join(work, 'input.mov'), aiff = join(work, 'voice.aiff'), pcm = join(work, 'speech.f32le');
  fixture('voice.aiff', aiff, 'c2bcdb22f20d054e34775c279b1638ffacbd24a644bdf15ff8645e61aa89126f');
  run(process.env.FFMPEG ?? 'ffmpeg', ['-nostdin', '-v', 'error', '-n', '-i', aiff, '-ar', '16000', '-ac', '1', '-f', 'f32le', pcm]);
  report.inputs.pcm = sha256(pcm);
  copyFileSync(dialogue, originals);
  const pictures = baseline.expected.pictures.slice(1).map(({ requestedUs, pts }, i) => {
    const raw = run(join(resources, 'analysis/bin/vite-cut-analysis'), ['picture', 'mov', 'base', String(requestedUs)], {
      cwd: work, env: { HOME: work, TMPDIR: work, LANG: 'en_US.UTF-8' },
    });
    const packet = JSON.parse(raw.trim().split('\n').at(-1));
    assert.equal(packet.event, 'result');
    assert.equal(packet.data.result.status, 'completed');
    assert.deepEqual(packet.data.result.pts, pts);
    const name = 'frame-' + (179 + i) + '.jpg', path = join(work, name);
    renameSync(join(work, 'evidence.jpg'), path);
    report.inputs[name] = sha256(path);
    return path;
  });
  return [resources, ...pictures, pcm];
}

const common = ['DiveTypes', 'DiveMemory', 'DiveReplay'];
const capture = [...common, 'DiveDelta', 'DiveOCR', 'DivePlayer', 'DiveScreen', 'DiveDesktop'];
function smoke(group, modules, args, validate) {
  const name = 'Dive' + group + 'Smoke';
  const work = join(dir, group);
  mkdirSync(work);
  const binary = join(dir, name);
  const result = report.groups[group] = {};
  let stage = 'compile';
  try {
    const src = modules.map(s => join(sources, s + '.swift')).concat(join(import.meta.dirname, name + '.swift'));
    result.sourceSha256 = createHash('sha256').update(src.map(sha256).join('')).digest('hex');
    const started = performance.now();
    run('xcrun', ['swiftc', '-target', 'arm64-apple-macosx26.0', '-swift-version', '5', '-parse-as-library',
      '-whole-module-optimization', ...(group === 'Studio' ? [] : ['-O']),
      '-module-cache-path', join(root, '.local/swift-cache'), ...src, '-o', binary], {
      stdio: ['ignore', 'pipe', process.env.CI ? 'pipe' : 'inherit'], timeout: 240_000,
    });
    result.compileMs = elapsed(started);
    result.binarySha256 = sha256(binary);
    stage = 'prepare';
    const input = args(work);
    stage = 'run';
    const before = performance.now();
    const raw = run(binary, input, { cwd: work, timeout: 180_000 + (group === 'Stress' ? seconds * 1000 : 0),
      env: { HOME: work, LANG: 'en_US.UTF-8', TMPDIR: work } });
    result.elapsedMs = elapsed(before);
    stage = 'validate';
    const data = JSON.parse(raw.trim().split('\n').at(-1));
    validate(data, result);
    result.status = 'passed';
  } catch (error) {
    result.status = 'failed';
    result.failure = { stage, reason: error.code === 'ETIMEDOUT' ? 'timeout' : 'invalid_result' };
    const check = error.stderr?.match(/^(?:DiveMedia |failed: )([a-zA-Z0-9_.-]{1,100})$/m);
    if (check) result.failure.check = check[1];
  }
  console.log(name, result.status, result.failure?.stage ?? '', result.elapsedMs ?? '');
}

function checks({ checks, status }, result) {
  assert.equal(status, 'passed');
  result.counts = countCases(checks.map(id => ({ id, status })));
  result.checks = checks;
}

// Keep only explicitly named numbers/flags. No worker messages, paths, frames or transcripts.
function stats(input, output, names) {
  for (const name of names) {
    const value = input[name];
    assert.ok(typeof value === 'boolean' || Number.isFinite(value) || (Array.isArray(value) && value.every(Number.isFinite)));
    output[name] = value;
  }
}

let stage = 'verify';
try {
  await verify();
  stage = 'fixtures';
  fixtures();
  stage = 'tests';
  smoke('Media', [...common, 'DiveCut', 'DiveMedia'], work => [join(resources, 'analysis'), dialogue, vfr, work], (data, result) => {
    checks(data, result);
    assert.equal(data.safeFrame, 180);
    assert.deepEqual(data.cutPTS, [[179, 30], [6, 1]]);
    assert.deepEqual(data.vfrPTS, [[4, 15], [4, 15], [2, 1], [34, 15]]);
    stats(data, result, ['requestedUs', 'safeFrame']);
    result.cutPTS = data.cutPTS;
    result.vfrPTS = data.vfrPTS;
  });
  smoke('Edit', [...common, 'DiveCut', 'DiveGate', 'DiveEdit', 'Draft', 'Engine'],
    work => [join(resources, 'engine/bin/vite-cut-engine'), dialogue, work], (data, result) => {
      result.counts = countCases(data.cases);
      result.checks = data.cases.map(c => c.id);
      assert.equal(result.counts.passed, result.counts.total);
      assert.deepEqual(data.previewFrames, [179, 180]);
      result.previewFrames = data.previewFrames;
      result.gateOnly = {};
      stats(data.gateOnly, result.gateOnly, ['samples', 'p95Us', 'maxUs', 'postStopWrites']);
    });
  smoke('Recovery', [...common, 'DiveCut', 'DiveGate', 'DiveEdit', 'Draft', 'Engine'],
    work => [join(resources, 'engine/bin/vite-cut-engine'), dialogue, work], (data, result) => {
      assert.equal(data.status, 'passed');
      assert.deepEqual(data.cases.map(c => c.childExit), [81,82]);
      assert.deepEqual(data.cases.map(c => c.outcome), ['mismatch','verified']);
      assert.deepEqual(data.cases.map(c => c.timelineStarts), [[0],[0,180]]);
      assert.ok(data.cases.every(c => c.parentUnchanged && !c.recoveryChangedProject && c.protectedReceiptRejected));
      result.counts = countCases(data.cases);
      assert.equal(result.counts.passed, 2);
      result.exits = data.cases.map(c => c.childExit);
    });
  smoke('Capture', capture, work => [dialogue, work], (data, result) => {
    assert.equal(data.desktopWrites, false);
    assert.equal(data.captureWindow, 'untested');
    stats(data, result, ['playerFrames', 'sceneChanges', 'intentionalFrameDrops', 'desktopWrites']);
    for (const key of ['geometry', 'seek', 'replacement', 'delayedOCR']) {
      assert.equal(data[key], 'passed');
      result[key] = data[key];
    }
  });
  smoke('Desktop', ['DiveDesktop','DiveDesktopPlan'], () => [], (data, result) => {
    assert.equal(data.scope, 'in_process_calibration');
    assert.equal(data.desktopWrites, false);
    assert.equal(data.realDesktop, 'untested');
    assert.equal(data.physicalTakeover, 'untested');
    assert.equal(data.stopCalls, 100);
    assert.equal(data.writesAfterStop, 0);
    assert.ok(Object.keys(data.checks).length >= 29 && Object.values(data.checks).every(v => v === true));
    checks({ ...data, checks: Object.keys(data.checks) },result);
    result.scope = data.scope;
    stats(data, result, ['fixtureActions','stopCalls','stopP95Ns','stopMaxNs','writesAfterStop']);
  });
  if (report.binaries.model.whisperSha256) {
    smoke('Model', ['DiveModel'], modelInputs, (data, result) => {
      stats(data, result, ['invalidRejected', 'voiceColdMs', 'voiceWarmMs', 'speechRecognized', 'timeout',
        'vision1Ms', 'vision3Ms', 'vision6Ms', 'missing']);
      assert.equal(data.invalidRejected, 5);
      assert.ok(data.speechRecognized && data.timeout && data.missing && data.vision3Ms.length === 10);
    });
  } else report.groups.Model = { status: 'untested', reason: 'missing_weights' };
  const all = readdirSync(sources).filter(s => s.endsWith('.swift') && s !== 'ViteCut.swift').sort();
  smoke('Studio', all.map(s => s.slice(0, -6)), work => [resources, dialogue, work, vfr], (data,result) => {
    checks(data,result);
    stats(data,result,['threeFrameQueryMs']);
    assert.equal(result.threeFrameQueryMs.length,5);
  });
  smoke('Load', [...capture,'DiveCut','Draft','Engine','DiveMedia','DiveModel'], work => [resources, dialogue, work], (data,result) => {
    assert.equal(data.status,'passed');
    assert.equal(data.exportsDecoded,9);
    assert.equal(data.released,true);
    assert.equal(data.fixtureSha256,baseline.inputs.dialogue);
    assert.ok(data.phases.length === 9 && data.phases.every(p => p.videoFramesDecoded === 240));
    stats(data,result,['elapsedSeconds','loops','playerFrames','playerFPS','frameDrops','reportedDrops','released','exportsDecoded']);
    assert.deepEqual(data.profiles.map(p => p.images),[1,3,6]);
    result.profiles = data.profiles.map(p => {
      const report = {};
      stats(p,report,['images','samples','fullyConcurrent','coldMs','warmSamples','warmP50Ms','warmP95Ms',
        'modelPeakRSS','modelRSSMeasured','hostPeakRSS']);
      assert.ok(p.warmSamples > 0 && p.fullyConcurrent > 0);
      return report;
    });
  });
  const release = join(root, 'artifacts/mac/0.5.0/vite-cut.app');
  if (existsSync(release)) {
    smoke('Rollback', [...common,'DiveCut','DiveGate','DiveEdit','Draft','Engine'], work => {
      verifySignature(release);
      for (const bundle of [app,release]) {
        verifySignature(join(bundle,'Contents/MacOS/vite-cut-review'));
        verifyNative(join(bundle,'Contents/Resources/engine'),'engine');
      }
      const identifier = bundle => run('plutil',['-extract','CFBundleIdentifier','raw','-o','-',join(bundle,'Contents/Info.plist')]).trim();
      assert.equal(identifier(app),identifier(release)+'.dive');
      return [release,app,dialogue,work];
    }, checks);
  } else report.groups.Rollback = { status:'untested',reason:'missing_release' };
  if (seconds) {
    smoke('Stress', capture, work => [work, String(seconds)], (data, result) => {
      stats(data, result, ['targetSeconds', 'elapsedSeconds', 'playerFrames', 'playerFPS', 'playerDrops',
        'syntheticSent', 'syntheticFrames', 'syntheticSkipped', 'syntheticDrops', 'alertOpportunities',
        'detected', 'closed', 'misreads', 'latencyP95Ms', 'latencyMaxMs', 'peakRSS', 'extraPeakBytes',
        'within256MiB', 'released', 'postStopRSS']);
      assert.equal(data.status, 'completed');
      assert.equal(data.targetSeconds, seconds);
      assert.ok(data.released && data.within256MiB && data.desktopActions === false);
    });
  } else report.groups.Stress = { status: 'untested', reason: 'not_requested' };
  stage = 'inputs_unchanged';
  assert.equal(sha256(dialogue), baseline.inputs.dialogue);
  assert.equal(sha256(vfr), baseline.inputs.vfr);
  assert.equal(sha256(join(dir, 'clock.wav')), report.inputs['clock.wav']);
  report.status = Object.values(report.groups).some(g => g.status === 'failed') ? 'failed' : 'passed';
} catch (error) {
  report.status = 'failed';
  report.failure = { stage, reason: error.code === 'ENOENT' ? 'missing_input' : 'invalid_input' };
  console.error('Dive 集成预检失败', stage, report.failure.reason);
} finally {
  report.elapsedMs = elapsed(start);
  const path = join(dir, 'summary.json');
  writeFileSync(path, JSON.stringify(report, null, 2) + '\n', { flag: 'wx' });
  console.log(relative(root, path));
  if (report.status !== 'passed') process.exitCode = 1;
}
