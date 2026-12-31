import { execFileSync } from 'node:child_process';
import assert from 'node:assert/strict';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { checkCut, checkExport, makeAssets, sha256 } from '../e2e/media.mjs';

const flag = { type: 'boolean' };
const { values } = parseArgs({ options: { export: flag, desk: flag, 'dive-replay': flag, vision: flag } });
const root = resolve(import.meta.dirname, '../..');
// The replay target must run on a fresh checkout, before there is an app or media worker.
if (values['dive-replay']) {
  if (values.export || values.desk) throw new Error('--dive-replay 不能与 --desk 或 --export 混用');
  const { runDive } = await import('./dive.mjs');
  process.exit(runDive(root, values.vision ?? false));
}
if (values.vision) throw new Error('--vision 只用于 --dive-replay');
const { verifyNative } = await import('../../packages/concat-adapter/native.mjs');
const mac = join(root, 'apps/desktop/mac');
const version = execFileSync('plutil', ['-extract', 'CFBundleShortVersionString', 'raw', '-o', '-',
  join(mac, 'Resources/Info.plist')], { encoding: 'utf8' }).trim();
const app = join(root, 'artifacts/mac', version, 'vite-cut.app');
const resources = join(app, 'Contents/Resources');
const { binary } = verifyNative(join(resources, 'engine'));
execFileSync('codesign', ['--verify', '--deep', '--strict', app]);
assert.equal(sha256(join(resources, 'Logo.png')), sha256(join(mac, 'Resources/Logo.png')));
const icon = readFileSync(join(resources, 'AppIcon.icns'));
assert.equal(icon.subarray(0, 4).toString(), 'icns');
assert.equal(icon.readUInt32BE(4), icon.length);

const runs = join(root, '.local/runs');
mkdirSync(runs, { recursive: true });
const dir = mkdtempSync(join(runs, 'Mac 剪辑-'));
console.log(dir);
const files = makeAssets(dir);
copyFileSync(join(resources, 'Logo.png'), join(dir, 'still.png'));
const original = [...Object.values(files), join(dir, 'still.png')].map(path => [path, sha256(path)]);
function smoke(name, sources, args = [dir]) {
  const output = join(dir, name);
  execFileSync('xcrun', ['swiftc', '-swift-version', '5', '-parse-as-library',
    '-module-cache-path', join(root, '.local/swift-cache'),
    ...sources.map(file => join(mac, 'Sources', file + '.swift')),
    join(import.meta.dirname, name + '.swift'), '-o', output], { stdio: 'inherit' });
  execFileSync(output, args, { stdio: 'inherit', timeout: 180_000 });
}
const cards = join(resources, 'model-cards.json');
assert.equal(sha256(cards), sha256(join(mac, 'Resources/model-cards.json')));
const desk = () => {
  verifyNative(join(resources,'analysis'),'analysis');
  const speech = join(root,'.local/analysis-fixture/dialogue.mov');
  const all = readdirSync(join(mac,'Sources')).filter(s=>s.endsWith('.swift') && s!=='ViteCut.swift');
  smoke('DeskSmoke',all.map(s=>s.slice(0,-6)),[dir,resources,...(values.export ? ['--export'] : []),
    ...(existsSync(speech) && existsSync(join(resources,'ggml-base.bin')) ? ['--speech',speech] : [])]);
  if (values.export) checkExport(join(dir,'trial.mp4'), { width:1080,height:1920,fpsNum:30,fpsDen:1,durationFrames:450 });
};
if(values.desk) desk();
else {
smoke('AccountModelsSmoke', ['AccountModels']);
smoke('ModelCardsSmoke', ['ModelCards'], [cards]);
smoke('ModelDirectorySmoke', ['AccountModels', 'ModelCards', 'ModelDirectory'], [dir, cards]);
smoke('OpenAISmoke', ['Draft', 'Engine', 'OpenAI', 'MediaSample', 'AccountModels', 'ModelCards', 'ModelRouting'], [dir, cards]);
smoke('Smoke', ['Draft', 'Engine'], [binary, dir, ...(values.export ? ['--export'] : [])]);
if (values.export) {
  const video = join(dir, 'draft.mp4');
  const decoded = checkExport(video, { width: 1080, height: 1920, fpsNum: 30, fpsDen: 1, durationFrames: 900 });
  checkCut(video, { timeline: { durationFrames: 900 }, decisions: [
    { assetId: 'A', timelineFrames: [0, 450] },
    { assetId: 'B', timelineFrames: [450, 900] },
  ] });
  console.log('MP4 第 450 帧切换，900 帧全部解码通过', decoded.sha256);
  const mixed = join(dir, 'mixed.mp4');
  checkExport(mixed, { width: 1080, height: 1920, fpsNum: 30, fpsDen: 1, durationFrames: 630 });
  const decode = args => execFileSync(process.env.FFMPEG || 'ffmpeg',
    ['-nostdin', '-v', 'error', '-i', mixed, ...args, 'pipe:1'], { timeout: 60000 });
  // The photo has black margins and a blue center. The following video fills the canvas.
  const pixels = decode(['-an', '-vsync', '0', '-vf', 'scale=12:20,format=rgb24', '-f', 'rawvideo']);
  assert.equal(pixels.length, 630 * 12 * 20 * 3);
  for (let i = 0; i < 630; i++) {
    const off = i * 12 * 20 * 3;
    assert.ok(i < 150 ? pixels[off + 2] < 30 : pixels[off + 2] > 90, '图片切点错误，帧 ' + i);
    if (i < 150) assert.ok(pixels[off + (10 * 12 + 6) * 3 + 2] > 140, '静态图片缺失');
  }
  const pcm = decode(['-vn', '-ac', '1', '-ar', '8000', '-f', 'f32le']);
  function amplitude(time, hz) {
    let re = 0, im = 0;
    for (let i = 0; i < 4000; i++) {
      const v = pcm.readFloatLE((time * 8000 + i) * 4);
      re += v * Math.cos(2 * Math.PI * hz * i / 8000);
      im += v * Math.sin(2 * Math.PI * hz * i / 8000);
    }
    return Math.hypot(re, im) / 2000;
  }
  const levels = [1, 14, 20].map(t => amplitude(t, 220));
  assert.ok(levels.every(v => Math.abs(v - 0.0625) < 0.005), JSON.stringify(levels));
  assert.ok(amplitude(14, 880) < 0.002, '静音片段仍有原声');
  console.log('混剪 630 帧通过，图片在第 150 帧切换，独立声轨及视频静音正确', levels);
  smoke('SampleSmoke', ['MediaSample']);
  smoke('PlaybackSmoke', ['Playback','Draft','Engine']);
  desk();
}
}
for (const [path, hash] of original) assert.equal(sha256(path), hash);
