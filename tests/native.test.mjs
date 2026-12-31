import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { addEngine, ffmpegInput } from '../scripts/build-engine.mjs';
import { engineInputs, exe, platform, verifyNative } from '../packages/concat-adapter/native.mjs';
import lock from '../upstreams.lock.json' with { type: 'json' };

const spec = lock.sources.concat;
const hash = text => createHash('sha256').update(text).digest('hex');

test('锁定图只增加一个本地包，保留上游版本和校验值', () => {
  const original = 'version = 4\n\n[[package]]\nname = "example"\nversion = "1.0.2"\n';
  const manifest = readFileSync(new URL('../native/engine/Cargo.toml', import.meta.url), 'utf8');
  const result = addEngine(original, manifest);
  assert.ok(result.startsWith(original));
  assert.equal(result.split('[[package]]').length, 3);
  assert.match(result, /"vite-cut-engine"/);
  assert.match(result, /"serde_json"/);
  assert.match(result, /"concat-host"/);
  assert.throws(() => addEngine(result, manifest), /锁条目/);
  assert.throws(() => addEngine(original, manifest + '\nother = "*"\n'), /workspace/);
});

test('选择平台对应的 FFmpeg 来源，拒绝缺失或错误的摘要', () => {
  const entries = 'source-ffmpeg  https://example.org/a.tar.xz ' + hash('a') +
    '\r\nffmpeg-win64  https://example.org/b.zip ' + hash('b');
  assert.equal(ffmpegInput(entries, 'darwin-arm64').checksum, hash('a'));
  assert.equal(ffmpegInput(entries, 'win32-x64').filename, 'b.zip');
  assert.throws(() => ffmpegInput(entries, 'unknown'), /平台/);
  assert.throws(() => ffmpegInput(entries.slice(0, -3), 'win32-x64'), /基线/);
});

test('加载本机构建前检查引擎、动态库、上游提交与本地入口摘要', t => {
  const dir = mkdtempSync(join(tmpdir(), 'vite-cut-engine-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const binary = 'bin/' + exe;
  const lib = process.platform === 'win32' ? 'bin/mock.dll' : 'Frameworks/mock.dylib';
  const record = {
    schemaVersion: 1, platform, commit: spec.commit, rustc: 'rustc ' + spec.rustToolchain,
    inputs: engineInputs(), files: { [binary]: hash(binary), [lib]: hash(lib) },
  };
  for (const name of Object.keys(record.files)) {
    mkdirSync(dirname(join(dir, name)), { recursive: true });
    writeFileSync(join(dir, name), name);
  }
  const manifest = data => writeFileSync(join(dir, 'manifest.json'), JSON.stringify(data));
  manifest(record);
  assert.equal(verifyNative(dir).binarySha256, hash(binary));
  for (const changed of [{ commit: 'stale' }, { inputs: {} }, { rustc: 'rustc 1.92.0' }]) {
    manifest({ ...record, ...changed });
    assert.throws(() => verifyNative(dir), /构建输入/);
  }
  manifest(record);
  writeFileSync(join(dir, lib), 'modified');
  assert.throws(() => verifyNative(dir), /摘要不符/);
  unlinkSync(join(dir, lib));
  assert.throws(() => verifyNative(dir), /缺失/);
});
