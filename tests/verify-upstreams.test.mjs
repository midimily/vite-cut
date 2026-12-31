import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { verifyUpstreams } from '../scripts/verify-upstreams.mjs';

const digest = text => createHash('sha256').update(text).digest('hex');

// A disposable checkout with both layouts lets CI exercise every check offline.
function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'vite-cut 核验 '));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', [
    '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid',
    '-c', 'core.hooksPath=.git/no-hooks', ...args,
  ], { cwd: dir, encoding: 'utf8' }).trim();
  git('init', '-q');
  git('config', '--local', 'core.autocrlf', 'false');
  mkdirSync(join(dir, 'src'));
  writeFileSync(join(dir, 'input.lock'), 'input');
  writeFileSync(join(dir, 'LICENSE'), 'notice');
  writeFileSync(join(dir, 'package.json'), JSON.stringify({
    name: 'demo', version: '1.0.0', engines: { node: '>=22.19.0' },
  }));
  writeFileSync(join(dir, 'src/Cargo.toml'), '[workspace.package]\r\nversion = "0.2.0"\r\n');
  writeFileSync(join(dir, 'src/rust-toolchain.toml'), '[toolchain]\nchannel = "1.95.0"\n');
  git('add', '--force', '.');
  const tree = git('write-tree');
  const commit = git('commit-tree', tree, '-m', 'fixture');
  git('update-ref', 'HEAD', commit);
  writeFileSync(join(dir, 'untracked.txt'), 'excluded');
  const snapshot = {
    localHint: dir, commit, tree,
    inputSha256: { 'input.lock': digest('input') },
    noticeSha256: { LICENSE: digest('notice') },
  };
  const pi = {
    ...snapshot,
    components: { demo: { scope: 'candidate', source: '.', declaredVersion: '1.0.0', node: '>=22.19.0' } },
    modelData: { manifest: '.manifest.json', manifestSha256: null },
  };
  const concat = {
    ...snapshot, workspaceVersion: '0.2.0', rustToolchain: '1.95.0',
    observedMacProbe: {
      platform: `${process.platform}-${process.arch}`, binaryHint: 'probe', binarySha256: digest('probe'),
    },
  };
  return { dir, git, lock: { schemaVersion: 1, project: 'vite-cut', sources: { pi, concat } } };
}

test('离线快照核验忽略未跟踪文件，缺少本机模型和观测程序只提示', async t => {
  const { lock } = fixture(t);
  const report = await verifyUpstreams({ lock });
  assert.deepEqual(report.errors, []);
  assert.equal(report.ok, true);
  assert.equal(report.sources.pi.trackedClean, true);
  assert.match(report.warnings.join('\n'), /\.manifest\.json/);
  assert.match(report.warnings.join('\n'), /probe/);
});

test('同时报告已暂存改动、文件缺失和许可摘要偏差', async t => {
  const { dir, git, lock } = fixture(t);
  writeFileSync(join(dir, 'LICENSE'), 'edited');
  rmSync(join(dir, 'input.lock'));
  git('add', '-u');
  const report = await verifyUpstreams({ lock });
  assert.equal(report.ok, false);
  for (const key of ['trackedClean', 'inputSha256 input.lock', 'noticeSha256 LICENSE']) {
    assert.ok(report.errors.some(error => error.includes(key)), key);
  }
});

test('工作区干净时仍检查完整提交号、树、组件及工具链声明', async t => {
  const { lock } = fixture(t);
  lock.sources.pi.commit = lock.sources.pi.commit.slice(0, 10);
  lock.sources.pi.components.demo.declaredVersion = '1.0.1';
  lock.sources.concat.tree = 'wrong';
  lock.sources.concat.workspaceVersion = '0.3.0';
  lock.sources.concat.rustToolchain = '1.90.0';
  const report = await verifyUpstreams({ lock });
  assert.equal(report.ok, false);
  assert.equal(report.sources.concat.trackedClean, true);
  for (const key of ['pi.commit', 'demo 版本', 'concat.tree', 'concat.workspaceVersion', 'concat.rustToolchain']) {
    assert.ok(report.errors.some(error => error.includes(key)), key);
  }
});

test('CLI 在找不到两个仓库时返回非零并输出可解析报告', () => {
  const { status, stdout } = spawnSync(process.execPath, [
    join(import.meta.dirname, '../scripts/verify-upstreams.mjs'),
    '--json', '--pi', import.meta.filename, '--concat', import.meta.filename,
  ], { encoding: 'utf8' });
  assert.equal(status, 1);
  const report = JSON.parse(stdout);
  assert.equal(report.ok, false);
  assert.equal(report.errors.length, 2);
});
