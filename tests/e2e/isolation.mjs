import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { connectConcat } from '../../packages/concat-adapter/client.mjs';
import { probe } from '../../packages/concat-adapter/probe.mjs';
import { unpack } from '../../packages/concat-adapter/replay.mjs';

// Both sides of the boundary are disposable. Even a broken write guard only
// creates a test project in the sibling folder allocated here.
const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'vite-cut isolation-')));
const root = join(tmp, 'workspace');
const sibling = join(tmp, 'workspace-other');
const name = '测试 工程';
const path = join(root, name);
let writer;
let other;
try {
  mkdirSync(sibling);
  writer = await connectConcat({ root });
  await probe(writer);
  const denied = await writer.call('project_create', { location: sibling, name });
  assert.equal(denied.isError, true, '不能在工作区外新建工程');
  assert.equal(existsSync(join(sibling, name)), false);
  unpack('project_create', await writer.call('project_create', { location: root, name }));
  unpack('project_save', await writer.call('project_save', { path }));
  other = await connectConcat({ root });
  await probe(other);
  const busy = await other.call('project_open', { path });
  assert.equal(busy.isError, true, '两个媒体进程不应同时持有同一工程');
  unpack('project_close', await writer.call('project_close', { path, save: false }));
  unpack('project_open', await other.call('project_open', { path }));
  unpack('project_close', await other.call('project_close', { path, save: false }));
  console.log('跨目录写入被拒绝，工程独占与关闭后移交通过');
} finally {
  await Promise.allSettled([writer?.close(), other?.close()]);
  rmSync(tmp, { recursive: true, force: true });
}
