import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { join, resolve } from 'node:path';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import lock from '../upstreams.lock.json' with { type: 'json' };
import { modelFile, whisper } from './whisper.mjs';

const root = resolve(import.meta.dirname, '..');
const spec = lock.sources.concat;
const repo = process.env.CONCAT_ROOT ?? resolve(root, spec.localHint);
const path = 'src/patches/whisper-rs-sys/whisper.cpp';
const version = 'vite-dive-model 1';
const source = ['native/dive-model/Model.swift', 'apps/desktop/mac/Sources/DiveModel.swift'];
const hash = file => createHash('sha256').update(readFileSync(file)).digest('hex');
const run = (cmd, args) => execFileSync(cmd, args, {
  cwd: root, encoding: 'utf8', stdio: ['ignore','pipe','pipe'], maxBuffer: 4 << 20, timeout: 240_000,
  env: { ...process.env, GIT_NO_LAZY_FETCH: '1' },
}).trim();

function buildSpeech(temp, out) {
  if (run('git', ['-C', repo, 'rev-parse', spec.commit + '^{tree}']) !== spec.tree)
    throw new Error('Concat 快照不匹配');
  const archive = join(temp, 'whisper.tar');
  run('git', ['-C', repo, 'archive', '--format=tar', '--output=' + archive, spec.commit, path]);
  run('tar', ['-xf', archive, '-C', temp]);
  const src = join(temp, path), build = join(temp, 'build'), install = join(temp, 'install');
  run('cmake', ['-S', src, '-B', build, '-DCMAKE_BUILD_TYPE=Release', '-DCMAKE_OSX_DEPLOYMENT_TARGET=26.0',
    '-DCMAKE_INSTALL_PREFIX=' + install, '-DBUILD_SHARED_LIBS=OFF', '-DGGML_OPENMP=OFF', '-DGGML_METAL=OFF',
    '-DGGML_CCACHE=OFF', '-DWHISPER_BUILD_TESTS=OFF', '-DWHISPER_BUILD_EXAMPLES=OFF', '-DWHISPER_BUILD_SERVER=OFF']);
  run('cmake', ['--build', build, '--parallel', '6', '--target', 'install']);
  copyFileSync(join(src, 'LICENSE'), join(out, 'whisper-LICENSE.txt'));
  return ['-D', 'DIVE_WHISPER', '-import-objc-header', join(install, 'include/whisper.h'),
    '-I', join(install, 'include'), '-L', join(install, 'lib'),
    '-lwhisper', '-lggml', '-lggml-cpu', '-lggml-blas', '-lggml-base', '-lc++', '-framework', 'Accelerate'];
}

export function buildDiveModel(resources) {
  const folder = join(resources, 'dive-model');
  const binary = join(folder, 'vite-dive-model');
  mkdirSync(folder, { recursive: true });
  const tmp = mkdtempSync(join(root, '.local/dive-build-'));
  try {
    const weights = join(resources, 'ggml-base.bin');
    const speech = existsSync(weights);
    if (speech && hash(weights) !== whisper.base) throw new Error('Whisper Base 校验失败');
    const flags = speech ? buildSpeech(tmp, folder) : [];
    run('xcrun', ['swiftc', '-target', 'arm64-apple-macosx26.0', '-swift-version', '5', '-O',
      '-module-cache-path', join(root, '.local/swift-cache'), '-parse-as-library', '-D', 'DIVE_WORKER',
      ...flags, ...source, '-o', binary]);
    run('codesign', ['--force', '--sign', '-', binary]);
    run('codesign', ['--verify', '--strict', binary]);
    if (run(binary, ['--version']) !== version) throw new Error('Dive 推理进程版本不匹配');
    const manifest = { version, binarySha256: hash(binary), whisperSha256: speech ? whisper.base : null,
      inputs: Object.fromEntries([...source, 'scripts/build-dive-model.mjs'].map(f => [f, hash(join(root, f))])),
      visual: 'Apple Vision', speech: speech ? { source: spec.commit, path, backend: 'CPU/Accelerate' } : null };
    writeFileSync(join(folder, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
    return manifest;
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  const resources = mkdtempSync(join(root, '.local/dive-resources-'));
  if (existsSync(modelFile('base'))) copyFileSync(modelFile('base'), join(resources, 'ggml-base.bin'));
  console.log(resources, buildDiveModel(resources));
}
