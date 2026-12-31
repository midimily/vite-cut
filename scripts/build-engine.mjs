import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  copyFileSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync,
  renameSync, rmSync, writeFileSync,
} from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { homedir } from 'node:os';
import { parseArgs } from 'node:util';
import lock from '../upstreams.lock.json' with { type: 'json' };
import { engineInputs, exe as engineExe, platform } from '../packages/concat-adapter/native.mjs';

const root = resolve(import.meta.dirname, '..');
const local = join(root, '.local');
const spec = lock.sources.concat;
const windows = process.platform === 'win32';
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const digest = path => sha(readFileSync(path));
// The locked ort-sys build script can download independently of cargo --offline.
// Check the same Apple silicon cache before building. Never use another ORT
// distribution silently when the upstream lock changes.
const ortArchive = '6934874e2e953576d9c1db47ff1af39c62c4f4220dbe6f988e131f72879674c7';
const ortStatic = 'd68759bf6c644dd5c6cb4e735699fba89e431b49ca588f73c11ee1c48ba838b3';
function checkOrt(required) {
  const lib = join(homedir(), 'Library/Caches/ort.pyke.io/dfbin/aarch64-apple-darwin', ortArchive, 'libonnxruntime.a');
  if (!existsSync(lib)) {
    if (required) throw new Error('缺少锁定的 Mac ONNX Runtime 1.28.0 缓存');
    return;
  }
  if (digest(lib) !== ortStatic) throw new Error('ONNX Runtime 静态库摘要不符');
}
const read = file => readFileSync(file, 'utf8');
const run = (program, args, env = process.env) =>
  execFileSync(program, args, { cwd: root, env, stdio: ['ignore', 'inherit', 'inherit'] });
const output = (program, args, env = process.env) =>
  execFileSync(program, args, { cwd: root, env, encoding: 'utf8' }).trim();

// Generate only the local package entry. Cargo --locked refuses any other
// change to the dependency graph, including every upstream crate checksum.
export function addEngine(upstreamLock, manifest, name = 'vite-cut-engine') {
  if (!['vite-cut-engine', 'vite-cut-analysis'].includes(name) || !manifest.includes('name = "' + name + '"')) {
    throw new Error('未知的本地包');
  }
  const version = manifest.match(/^version = "(\d+\.\d+\.\d+)"$/m)?.[1];
  const lines = manifest.split('[dependencies]')[1]?.split(/\r?\n/) ?? [];
  const deps = lines.filter(line => line && !line.startsWith('#')).map(line => {
    const match = line.match(/^([a-z0-9_-]+)(?:\.workspace = true| = \{ workspace = true, .+ \})$/);
    if (!match) throw new Error(`仅允许锁定的 workspace 依赖 ${line}`);
    return ' "' + match[1] + '",';
  });
  if (!version || !deps.length || upstreamLock.includes('name = "' + name + '"')) {
    throw new Error('无法生成独立引擎锁条目');
  }
  return upstreamLock.trimEnd() + '\n\n[[package]]\nname = "' + name + '"\nversion = "' +
    version + '"\ndependencies = [\n' + deps.sort().join('\n') + '\n]\n';
}

function snapshot(source, work, component) {
  const git = (...args) => output('git', ['--no-optional-locks', '-C', source, ...args]);
  if (git('rev-parse', spec.commit + '^{tree}') !== spec.tree) throw new Error('Concat 源码树不匹配');
  const archive = join(work, 'snapshot.tar');
  run('git', ['-C', source, 'archive', '--format=tar', '--output=' + archive,
    spec.commit, 'src', 'scripts/ci', ...Object.keys(spec.noticeSha256)]);
  run('tar', ['-xf', archive, '-C', work]);
  for (const [path, expected] of Object.entries({ ...spec.inputSha256, ...spec.noticeSha256,
    ...(component === 'analysis' ? spec.analysisAssetSha256 : {}) })) {
    if (digest(join(work, path)) !== expected) throw new Error(`Concat 快照摘要不符 ${path}`);
  }
  const name = 'vite-cut-' + component;
  const destination = join(work, 'src/crates', name);
  mkdirSync(destination);
  for (const entry of ['Cargo.toml', 'src']) {
    cpSync(join(root, 'native', component, entry), join(destination, entry), { recursive: true });
  }
  const file = join(work, 'src/Cargo.lock');
  writeFileSync(file, addEngine(read(file), read(join(destination, 'Cargo.toml')), name));
  return digest(file);
}

export function ffmpegInput(deps, target) {
  const name = { 'darwin-arm64': 'source-ffmpeg', 'win32-x64': 'ffmpeg-win64' }[target];
  if (!name) throw new Error(`尚未登记平台 ${target}`);
  const line = deps.split(/\r?\n/).find(row => row.startsWith(name + ' '));
  const [, url, checksum] = line?.trim().split(/\s+/) ?? [];
  if (!url?.startsWith('https://') || !/^[a-f0-9]{64}$/.test(checksum)) throw new Error(`缺少 ${name} 的下载基线`);
  return { url, checksum, filename: basename(new URL(url).pathname) };
}

function ffmpeg(work, offline) {
  const source = ffmpegInput(read(join(work, 'scripts/ci/deps.lock')), platform);
  const cache = join(local, 'downloads', source.filename);
  const prefix = join(local, 'ffmpeg');
  const recipe = join(work, 'src/scripts/ffmpeg-macos.sh');
  const stamp = join(prefix, '.vite-cut-input');
  const key = [platform, source.checksum, windows ? '' : digest(recipe)].join(':');
  if (!existsSync(stamp) || read(stamp).trim() !== key) {
    if (existsSync(prefix)) throw new Error('已有 .local/ffmpeg 缺少匹配的构建记录，请移开旧目录后再构建');
    if (!existsSync(cache)) {
      if (offline) throw new Error(`缺少离线输入 ${source.filename}`);
      mkdirSync(dirname(cache), { recursive: true });
      const tmp = join(work, source.filename);
      run('curl', ['-fsSL', '--retry', '3', '--proto', '=https', source.url, '-o', tmp]);
      if (digest(tmp) !== source.checksum) throw new Error(`${source.filename} 下载摘要不符`);
      renameSync(tmp, cache);
    }
    if (digest(cache) !== source.checksum) throw new Error(`${source.filename} 缓存摘要不符`);
    const unpack = join(work, 'ffmpeg');
    mkdirSync(unpack);
    run('tar', ['-xf', cache, '-C', unpack]);
    if (windows) {
      const folders = readdirSync(unpack).filter(dir => existsSync(join(unpack, dir, 'lib/avcodec.lib')));
      if (folders.length !== 1) throw new Error('Windows FFmpeg 归档缺少唯一的 lib/avcodec.lib');
      renameSync(join(unpack, folders[0]), prefix);
    } else {
      const version = source.filename.match(/^ffmpeg-([0-9.]+)\.tar\.xz$/)?.[1];
      if (!version || !existsSync(join(unpack, 'ffmpeg-' + version, 'configure'))) throw new Error('FFmpeg 源码目录缺失');
      run('bash', [recipe, prefix], { ...process.env, FFMPEG_VERSION: version, FFMPEG_WORK_DIR: unpack });
    }
    writeFileSync(stamp, key + '\n');
  }
  for (const part of ['include/libavcodec/avcodec.h', windows ? 'lib/avcodec.lib' : 'lib/libavcodec.dylib']) {
    if (!existsSync(join(prefix, part))) throw new Error(`缺少 FFmpeg 开发文件 ${part}`);
  }
  return { prefix, source };
}

function bundle(work, env, details, component) {
  const exe = component === 'engine' ? engineExe : 'vite-cut-analysis';
  const dest = join(work, 'bundle');
  const bin = join(dest, 'bin');
  const binary = join(bin, exe);
  mkdirSync(bin, { recursive: true });
  copyFileSync(join(env.CARGO_TARGET_DIR, 'quick', exe), binary);
  if (windows) {
    const dlls = join(env.FFMPEG_DIR, 'bin');
    for (const name of readdirSync(dlls).filter(n => n.toLowerCase().endsWith('.dll'))) {
      copyFileSync(join(dlls, name), join(bin, name));
    }
  } else {
    const libs = join(dest, 'Frameworks');
    run('dylibbundler', ['-od', '-b', '-x', binary, '-d', libs, '-p', '@executable_path/../Frameworks']);
    for (const file of [...readdirSync(libs).map(name => join(libs, name)), binary]) {
      run('codesign', ['--force', '-s', '-', file]);
      const paths = output('otool', ['-L', file]).split('\n').slice(1).map(line => line.trim());
      if (paths.some(line => !/^(?:@executable_path\/\.\.\/Frameworks\/|\/usr\/lib\/|\/System\/Library\/)/.test(line))) {
        throw new Error(`未隔离的动态库依赖 ${file}\n${paths.join('\n')}`);
      }
    }
  }
  const version = output(binary, ['--version']);
  const libraries = windows ? 'bin' : 'Frameworks';
  const files = ['bin/' + exe, ...readdirSync(join(dest, libraries))
    .filter(name => name !== exe).map(name => libraries + '/' + name)];
  if (component === 'analysis') {
    const helper = join(bin, 'vite-cut-search-text');
    run('xcrun', ['swiftc', '-O', '-module-cache-path', join(local, 'swift-cache'),
      join(root, 'native/analysis/SearchText.swift'), '-o', helper]);
    run('codesign', ['--force', '-s', '-', helper]);
    files.push('bin/vite-cut-search-text');
    const photo = join(bin, 'vite-cut-photo');
    run('xcrun', ['swiftc', '-O', '-parse-as-library', '-module-cache-path', join(local, 'swift-cache'),
      join(root, 'native/analysis/Photo.swift'), join(root, 'apps/desktop/mac/Sources/MediaSample.swift'), '-o', photo]);
    run('codesign', ['--force', '-s', '-', photo]);
    files.push('bin/vite-cut-photo');
  }
  const manifest = { schemaVersion: 1, platform, version, commit: spec.commit, ...details,
    inputs: engineInputs(component), files: Object.fromEntries(files.map(name => [name, digest(join(dest, name))])) };
  writeFileSync(join(dest, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
  const out = join(local, component);
  if (existsSync(out)) {
    if (!existsSync(join(out, 'manifest.json'))) throw new Error('拒绝替换未知目录 ' + out);
    renameSync(out, join(work, 'previous'));
  }
  try {
    renameSync(dest, out);
  } catch (err) {
    if (existsSync(join(work, 'previous'))) renameSync(join(work, 'previous'), out);
    throw err;
  }
  console.log(version, platform, manifest.files['bin/' + exe]);
}

function main() {
  const { values } = parseArgs({ options: { concat: { type: 'string' }, offline: { type: 'boolean' }, analysis: { type: 'boolean' } } });
  if (values.analysis && platform !== 'darwin-arm64') throw new Error('分析进程当前仅验证 Mac arm64');
  const component = values.analysis ? 'analysis' : 'engine';
  const source = values.concat ? resolve(values.concat) : resolve(root, spec.localHint);
  mkdirSync(local, { recursive: true });
  if (lstatSync(local).isSymbolicLink()) throw new Error('拒绝通过 .local 链接写入');
  const env = { ...process.env, CARGO_HOME: join(local, 'cargo'), CARGO_TARGET_DIR: join(local, 'target'),
    CARGO_PROFILE_QUICK_INCREMENTAL: 'false', CARGO_PROFILE_QUICK_BUILD_OVERRIDE_OPT_LEVEL: '0',
    RUSTUP_AUTO_INSTALL: '0' };
  if (existsSync(join(local, 'toolchain/settings.toml'))) env.RUSTUP_HOME = join(local, 'toolchain');
  const channel = spec.rustToolchain;
  const rustc = output('rustup', ['run', channel, 'rustc', '--version'], env);
  if (rustc.split(' ')[1] !== channel) throw new Error(`需要 Rust ${channel}`);
  if (!windows && !env.LIBCLANG_PATH) {
    env.LIBCLANG_PATH = resolve(dirname(output('xcrun', ['--find', 'clang'])), '../lib');
  }
  const work = mkdtempSync(join(local, 'engine-work-'));
  try {
    const cargoLockSha256 = snapshot(source, work, component);
    if (values.analysis) {
      if (env.ORT_LIB_LOCATION || env.ORT_LIB_PATH) throw new Error('分析构建不接受自定义 ORT 路径');
      checkOrt(values.offline);
    }
    const { prefix, source: input } = ffmpeg(work, values.offline);
    env.FFMPEG_DIR = prefix;
    if (windows) {
      const key = Object.keys(env).find(name => name.toUpperCase() === 'PATH') ?? 'Path';
      env[key] = join(prefix, 'bin') + ';' + (env[key] ?? '');
    }
    run('cargo', ['+' + channel, 'build', '--profile', 'quick', '--locked', '-p', 'vite-cut-' + component,
      '--manifest-path', join(work, 'src/Cargo.toml'), ...(values.offline ? ['--offline'] : [])], env);
    if (values.analysis) checkOrt(true);
    bundle(work, env, { rustc, cargoLockSha256, ffmpeg: input,
      ...(values.analysis ? { ort: { version: '1.28.0', archiveSha256: ortArchive, staticSha256: ortStatic } } : {}),
    }, component);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  try { main(); } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
