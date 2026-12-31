import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  copyFileSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import { modelFile, whisper } from './whisper.mjs';
import { platform, verifyNative } from '../packages/concat-adapter/native.mjs';
import { buildDiveModel } from './build-dive-model.mjs';

const root = resolve(import.meta.dirname, '..');
const mac = join(root, 'apps/desktop/mac');
const resources = join(mac, 'Resources');
const plist = join(resources, 'Info.plist');
const engine = join(root, '.local/engine');
const analysis = join(root, '.local/analysis');
const run = (cmd, args) => execFileSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] }).trim();
const field = (file, key) => run('plutil', ['-extract', key, 'raw', '-o', '-', file]);

const story = process.argv.includes('--story');
const dive = story || process.argv.includes('--dive');
const id = field(plist, 'CFBundleIdentifier') + (story ? '.story' : dive ? '.dive' : '');
const version = story ? '0.6.1' : field(plist, 'CFBundleShortVersionString');
const out = join(root, 'artifacts/mac', version + (story ? '-story' : dive ? '-dive' : ''));
const app = join(out, 'vite-cut.app');

function icons(work, dest) {
  const original = join(resources, 'Logo.png');
  copyFileSync(original, join(dest, 'Logo.png'));
  const key = createHash('sha256').update(readFileSync(original)).digest('hex');
  const cache = join(root, '.local/mac-icons');
  const cached = join(cache, key + '.icns');
  const icon = join(dest, 'AppIcon.icns');
  if (existsSync(cached)) {
    copyFileSync(cached, icon);
    return;
  }
  const set = join(work, 'AppIcon.iconset');
  mkdirSync(set);
  for (const size of [16, 32, 128, 256, 512]) {
    for (const scale of [1, 2]) {
      const side = String(size * scale);
      const file = join(set, `icon_${size}x${size}${scale === 2 ? '@2x' : ''}.png`);
      run('sips', ['-z', side, side, original, '--out', file]);
    }
  }
  run('iconutil', ['-c', 'icns', set, '-o', icon]);
  mkdirSync(cache, { recursive: true });
  copyFileSync(icon, cached);
}

function build(work) {
  const bundle = join(work, 'vite-cut.app');
  const contents = join(bundle, 'Contents');
  const dest = join(contents, 'Resources');
  const binary = join(contents, 'MacOS/vite-cut');
  const cache = join(root, '.local/swift-cache');
  mkdirSync(join(contents, 'MacOS'), { recursive: true });
  mkdirSync(dest);
  mkdirSync(cache, { recursive: true });
  copyFileSync(plist, join(contents, 'Info.plist'));
  if (dive) {
    const info = join(contents, 'Info.plist');
    run('plutil', ['-replace', 'CFBundleIdentifier', '-string', id, info]);
    run('plutil', ['-replace', 'CFBundleDisplayName', '-string', story ? 'vite-cut 编剧与剪辑' : 'vite-cut Dive', info]);
    if (story) {
      run('plutil', ['-insert', 'ViteStoryBuild', '-bool', 'YES', info]);
      run('plutil', ['-replace', 'CFBundleShortVersionString', '-string', version, info]);
      run('plutil', ['-replace', 'CFBundleVersion', '-string', '7', info]);
    }
    run('plutil', ['-insert', 'ViteDiveDevelopment', '-bool', 'YES', info]);
    run('plutil', ['-insert', 'NSMicrophoneUsageDescription', '-string',
      '仅在你开启 Dive 语音时在本机识别剪辑问题与停止词，关闭后停止采集。', info]);
    run('plutil', ['-insert', 'NSScreenCaptureUsageDescription', '-string',
      '仅观察你在系统面板选定的窗口，用于本地文字识别和框选。', info]);
  }
  const cards = join(resources, 'model-cards.json');
  if (!JSON.parse(readFileSync(cards, 'utf8')).length) throw new Error('缺少模型能力资料');
  copyFileSync(cards, join(dest, 'model-cards.json'));
  const weights = modelFile('base');
  if (existsSync(weights)) {
    if (createHash('sha256').update(readFileSync(weights)).digest('hex') !== whisper.base)
      throw new Error('Whisper Base 校验失败');
    copyFileSync(weights, join(dest, 'ggml-base.bin'));
  }
  if (dive) buildDiveModel(dest);
  icons(work, dest);
  const decoded = join(work, 'Check.iconset');
  run('iconutil', ['-c', 'iconset', join(dest, 'AppIcon.icns'), '-o', decoded]);
  if (readdirSync(decoded).filter(f => f.endsWith('.png')).length !== 10) {
    throw new Error('应用图标缺少分辨率，请检查 .local/mac-icons 缓存');
  }
  const sources = join(mac, 'Sources');
  const files = readdirSync(sources).filter(f => f.endsWith('.swift')).sort().map(f => join(sources, f));
  const review = join(contents, 'MacOS/vite-cut-review');
  run('xcrun', ['swiftc', '-target', 'arm64-apple-macosx' + field(plist, 'LSMinimumSystemVersion'),
    '-swift-version','5','-parse-as-library','-module-cache-path',cache,
    ...['Draft','Engine','Playback'].map(name=>join(sources,name+'.swift')),
    join(root,'native/drafts/Portrait.swift'),join(root,'native/drafts/Review.swift'),'-o',review]);
  run('codesign',['--force','--sign','-',review]);
  run('xcrun', ['swiftc', '-target', 'arm64-apple-macosx' + field(plist, 'LSMinimumSystemVersion'),
    '-swift-version', '5', '-parse-as-library', '-module-name', 'ViteCut', '-module-cache-path', cache,
    '-framework', 'SwiftUI', '-framework', 'AppKit', '-framework', 'AVFoundation', '-framework', 'AVKit',
    ...files, '-o', binary]);

  // Keep the engine's signed files and @executable_path/../Frameworks layout intact.
  const embedded = join(dest, 'engine');
  for (const folder of [engine, analysis]) {
    const target = folder === engine ? embedded : join(dest, 'analysis');
    mkdirSync(target);
    for (const entry of ['bin', 'Frameworks', 'manifest.json']) {
      cpSync(join(folder, entry), join(target, entry), { recursive: true });
    }
  }
  run('codesign', ['--force', '--sign', '-', bundle]);
  run('codesign', ['--verify', '--deep', '--strict', bundle]);
  const { binary: helper, version: engineVersion } = verifyNative(embedded);
  if (run(helper, ['--version']) !== engineVersion) throw new Error('包内引擎版本不匹配');
  const worker = verifyNative(join(dest, 'analysis'), 'analysis');
  if (run(worker.binary, ['--version']) !== worker.version) throw new Error('包内分析进程版本不匹配');
  return bundle;
}

function main() {
  if (platform !== 'darwin-arm64') throw new Error('当前 Mac 开发版需要 Apple Silicon');
  if (!existsSync(join(engine, 'manifest.json'))) throw new Error('请先运行 npm run build:engine');
  verifyNative(engine);
  if (!existsSync(join(analysis, 'manifest.json'))) throw new Error('请先运行 npm run build:analysis');
  verifyNative(analysis, 'analysis');
  if (existsSync(app) && (!lstatSync(app).isDirectory() ||
      field(join(app, 'Contents/Info.plist'), 'CFBundleIdentifier') !== id)) {
    throw new Error('拒绝替换未知的 vite-cut.app');
  }
  mkdirSync(out, { recursive: true });
  const work = mkdtempSync(join(out, '.build-'));
  const previous = join(work, 'previous.app');
  let published = false;
  try {
    const bundle = build(work);
    if (existsSync(app)) renameSync(app, previous);
    try {
      renameSync(bundle, app);
      published = true;
    } catch (error) {
      if (existsSync(previous)) renameSync(previous, app);
      throw error;
    }
    console.log(app);
  } finally {
    if (published || !existsSync(previous)) rmSync(work, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  try { main(); } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
