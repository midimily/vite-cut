// Synthetic project only. StoryPacketChecks intercepts all model calls with URLProtocol.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, writeFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { platform, verifyNative } from '../../packages/concat-adapter/native.mjs';
import { checkModel } from '../../scripts/whisper.mjs';
import { checkExport, makeAssets, sha256 } from '../e2e/media.mjs';
import baseline from '../fixtures/dive/baseline.json' with { type: 'json' };

const root = resolve(import.meta.dirname, '../..');
const mac = join(root, 'apps/desktop/mac');
const app = join(root, 'artifacts/mac/0.6.1-story/vite-cut.app');
const resources = join(app, 'Contents/Resources');
const runs = join(root, '.local/runs');
mkdirSync(runs, { recursive: true });
const dir = mkdtempSync(join(runs, 'story-'));
console.log(dir);
const movie = join(dir, 'dialogue.mov');
const binary = join(dir, 'StorySmoke');
const report = {
  v: 1, suite: 'mac-story', runId: basename(dir), platform, node: process.version,
  fixture: baseline.fixture, modelTransport: 'URLProtocol', inputs: {}, binaries: {}, elapsedMs: {},
};
const run = (program, args, opts = {}) => execFileSync(program, args, {
  cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'], timeout: 60_000, ...opts,
}).trim();
let stage;
async function step(name, fn) {
  stage = name;
  const start = performance.now();
  try { return await fn(); }
  finally { report.elapsedMs[name] = Math.round(performance.now() - start); }
}

async function verify() {
  assert.ok(existsSync(app), '请先构建编剧版应用 npm run build:mac:story');
  run('codesign', ['--verify', '--deep', '--strict', app]);
  const field = name => run('plutil', ['-extract', name, 'raw', '-o', '-', join(app, 'Contents/Info.plist')]);
  assert.equal(field('ViteStoryBuild'), 'true');
  assert.equal(field('CFBundleShortVersionString'), '0.6.1');
  assert.equal(field('CFBundleIdentifier'), 'com.midimily.vite-cut.story');
  report.binaries.app = sha256(join(app, 'Contents/MacOS/vite-cut'));
  for (const name of ['engine', 'analysis']) {
    const { binary, version, binarySha256 } = verifyNative(join(resources, name), name);
    run('codesign', ['--verify', '--strict', binary]);
    assert.equal(run(binary, ['--version']), version);
    report.binaries[name] = { version, binarySha256 };
  }
  for (const name of ['Logo.png', 'model-cards.json']) {
    assert.equal(sha256(join(resources, name)), sha256(join(mac, 'Resources', name)));
  }
  const weights = join(resources, 'ggml-base.bin');
  report.localTranscriptionAvailable = existsSync(weights);
  if (report.localTranscriptionAvailable) await checkModel(weights, 'base');
}

function prepare() {
  const source = join(root, '.local/analysis-fixture/dialogue.mov');
  const info = lstatSync(source, { throwIfNoEntry: false });
  assert.ok(info?.isFile() && info.size < 8 << 20, '缺少校准片，请先运行 npm run test:analysis');
  copyFileSync(source, movie);
  assert.equal(sha256(movie), baseline.inputs.dialogue, '合成语音样片与基准不符');
  const still = join(dir, 'still.png');
  copyFileSync(join(resources, 'Logo.png'), still);
  for (const path of [movie, still, ...Object.values(makeAssets(dir))]) report.inputs[basename(path)] = sha256(path);
}

function compile() {
  const src = join(mac, 'Sources');
  const files = readdirSync(src).filter(f => f.endsWith('.swift') && f !== 'ViteCut.swift').sort().map(f => join(src, f));
  for (const test of ['StoryPlanChecks', 'StoryPacketChecks', 'StorySmoke']) {
    files.push(join(import.meta.dirname, test + '.swift'));
  }
  report.sourceSha256 = createHash('sha256').update(files.map(sha256).join('')).digest('hex');
  // Keep Swift preconditions enabled in all test and application files.
  run('xcrun', ['swiftc', '-target', 'arm64-apple-macosx26.0', '-swift-version', '5', '-parse-as-library',
    '-whole-module-optimization', '-Onone', '-module-cache-path', join(root, '.local/swift-cache'),
    ...files, '-o', binary], { timeout: 240_000 });
  report.binaries.smoke = sha256(binary);
}

function smoke() {
  const output = run(binary, [resources, dir, movie], {
    cwd: dir, timeout: 300_000, env: { HOME: dir, TMPDIR: dir, LANG: 'en_US.UTF-8' },
  });
  const result = JSON.parse(output.split('\n').at(-1));
  assert.equal(result.status, 'passed');
  assert.ok(Array.isArray(result.checks) && result.checks.length > 0);
  for (const key of ['frames', 'observed', 'moments', 'options']) {
    assert.ok(Number.isSafeInteger(result[key]) && result[key] > 0, key);
  }
  assert.ok(result.moments >= 2 && result.options >= 2 && result.options <= 3);
  assert.ok(result.observed <= result.frames);
  assert.ok(Number.isSafeInteger(result.jumpFrame) && result.jumpFrame >= 0 && result.jumpFrame < result.frames);
  assert.ok(Number.isFinite(result.duration) && Math.abs(result.duration - result.frames / 30) < 0.05);
  assert.equal(result.shorter, true);
  assert.equal(result.swapped, true);
  return result;
}

// This fixture has three excerpts of A with a moving white block, then a
// square photo. A valid duration alone would not catch three copies of A's head.
function checkTrialContent() {
  const decode = (file, args) => execFileSync(process.env.FFMPEG || 'ffmpeg', [
    '-nostdin', '-v', 'error', '-i', join(dir, file), ...args, 'pipe:1',
  ], { timeout: 60_000, maxBuffer: 5 << 20 });
  const picture = ['-an', '-vf', 'scale=36:64,format=rgb24', '-f', 'rawvideo'];
  const a = decode('a.mp4', picture), movie = decode('trial.mp4', picture);
  const area = 36 * 64;
  assert.equal(movie.length, 360 * area * 3);
  function marker(pixels, frame) {
    let sum = 0, count = 0;
    for (let i = 0; i < area; i++) {
      if (pixels[(frame * area + i) * 3] > 150) { sum += i % 36; count++; }
    }
    assert.ok(count > 0, '运动标记缺失 ' + frame);
    return sum / count;
  }
  let maxError = 0;
  for (let f = 0; f < 270; f++) {
    // Each of the three 160-frame sections uses 90 frames centred on its evidence.
    const source = [36, 196, 356][Math.floor(f / 90)] + f % 90;
    const diff = Math.abs(marker(movie, f) - marker(a, source));
    assert.ok(diff <= 0.5, '试剪和原片不对应，帧 ' + f);
    maxError = Math.max(maxError, diff);
  }
  for (let f = 270; f < 360; f++) {
    const off = f * area * 3;
    assert.ok(movie[off + 2] < 30 && movie[off + (32 * 36 + 18) * 3 + 2] > 180, '照片缺失，帧 ' + f);
  }
  const pcm = decode('trial.mp4', ['-vn', '-ac', '1', '-ar', '8000', '-f', 'f32le']);
  function amplitude(start, hz) {
    let re = 0, im = 0;
    for (let i = 0; i < 4000; i++) {
      const value = pcm.readFloatLE((start * 8000 + i) * 4);
      const phase = 2 * Math.PI * hz * i / 8000;
      re += value * Math.cos(phase);
      im += value * Math.sin(phase);
    }
    return Math.hypot(re, im) / 2000;
  }
  const bed = [1, 5, 10].map(t => amplitude(t, 220));
  assert.ok(bed.every(x => Math.abs(x - 0.125 * 0.35) < 0.004), '独立声音电平异常');
  assert.ok(amplitude(1, 880) < 0.002 && amplitude(5, 880) > 0.11 && amplitude(7, 880) < 0.002,
    '原声音频位置异常');
  return { comparedFrames: 270, photoFrames: 90, maxErrorAt36px: maxError, bed };
}

try {
  await step('verify', verify);
  await step('prepare', prepare);
  await step('compile', compile);
  report.smoke = await step('smoke', smoke);
  report.export = await step('export', () => checkExport(join(dir, 'trial.mp4'), {
    width: 1080, height: 1920, fpsNum: 30, fpsDen: 1, durationFrames: report.smoke.frames,
  }));
  report.content = await step('content', checkTrialContent);
  await step('inputs', () => {
    for (const [name, hash] of Object.entries(report.inputs)) {
      assert.equal(sha256(join(dir, name)), hash, '原片有变化 ' + name);
    }
    report.inputsUnchanged = true;
  });
  report.status = 'passed';
  console.log('编剧试剪通过', report.smoke, report.export.sha256);
} catch (error) {
  report.status = 'failed';
  report.failedStage = stage;
  throw error;
} finally {
  writeFileSync(join(dir, 'summary.json'), JSON.stringify(report, null, 2) + '\n', { flag: 'wx' });
}
