import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { catalog } from '../scripts/catalog.mjs';

const sha256 = value => createHash('sha256').update(value).digest('hex');
const provider = '{"sample":"测试"}\n';

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'vite-cut-catalog-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const pi = join(root, '.local/pi');
  const dir = join(pi, 'packages/ai/src/providers/data');
  mkdirSync(dir, { recursive: true });
  mkdirSync(join(pi, 'packages/ai/scripts'));
  mkdirSync(join(root, 'docs'));
  writeFileSync(join(pi, 'packages/ai/scripts/check-model-data.ts'), 'process.exit(0)');
  writeFileSync(join(pi, '.vite-cut-commit'), 'a'.repeat(40));
  writeFileSync(join(pi, 'input.lock'), 'sample');
  writeFileSync(join(root, 'upstreams.lock.json'), JSON.stringify({
    sources: { pi: { commit: 'a'.repeat(40), inputSha256: { 'input.lock': sha256('sample') } } },
  }));
  writeFileSync(join(dir, 'demo.json'), provider);
  writeFileSync(join(dir, '.manifest.json'), JSON.stringify({
    schemaVersion: 6, generatedAt: '2026-12-29T00:00:00Z', files: { 'demo.json': sha256(provider) },
  }));
  const run = action => catalog(action, root);
  return { root, pi, dir, run };
}

test('模型归档可重复核验，恢复保持原字节并拒绝覆盖', t => {
  const { root, dir, run } = fixture(t);
  const record = run('archive');
  assert.equal(record.providerCount, 1);
  assert.ok(!JSON.stringify(record).includes('测试'));
  assert.deepEqual(run('archive'), record);
  assert.throws(() => run('restore'), /拒绝覆盖/);
  renameSync(dir, join(root, 'previous'));
  assert.deepEqual(run(), record);
  assert.equal(existsSync(dir), false);
  assert.deepEqual(run('restore'), record);
  assert.equal(readFileSync(join(dir, 'demo.json'), 'utf8'), provider);
  assert.equal(sha256(readFileSync(join(dir, '.manifest.json'))), record.manifestSha256);
});

test('拒绝隔离副本数据漂移和损坏的制品', t => {
  const { root, dir, run } = fixture(t);
  const { artifactSha256 } = run('archive');
  writeFileSync(join(dir, 'demo.json'), 'edited');
  assert.throws(() => run('verify'), /不匹配/);
  assert.throws(() => run('archive'), /摘要无效/);
  renameSync(dir, join(root, 'previous'));
  writeFileSync(join(root, '.local/catalog', `${artifactSha256}.json`), '{}');
  assert.throws(() => run('restore'), /制品摘要不匹配/);
  assert.equal(existsSync(dir), false);
});

test('禁止向链接到外部目录的 Pi 副本恢复', t => {
  const { root, pi, run } = fixture(t);
  run('archive');
  const other = join(root, 'other');
  renameSync(pi, other);
  symlinkSync(other, pi, 'junction');
  assert.throws(() => run('restore'), /符号链接/);
});
