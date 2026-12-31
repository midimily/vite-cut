import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { cpSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { connectConcat } from '../../packages/concat-adapter/client.mjs';
import { probe } from '../../packages/concat-adapter/probe.mjs';
import { reconcileSave, writeJournal } from '../../packages/concat-adapter/recovery.mjs';
import { unpack } from '../../packages/concat-adapter/replay.mjs';
import { sha256 } from './media.mjs';
import plan from '../fixtures/edit-plan.json' with { type: 'json' };

const json = path => JSON.parse(readFileSync(path, 'utf8'));

// Terminate only the Node host started here. Its stdio disconnects while
// the project is still open; the engine releases its own lock on EOF.
async function interruptHost() {
  const host = fork(new URL('./replay.mjs', import.meta.url), ['--interrupt-after-save'], {
    execArgv: [], timeout: 90_000,
  });
  let notice;
  host.once('message', message => {
    if (message.stage !== 'project_save') return;
    notice = message;
    host.kill('SIGKILL');
  });
  const [, signal] = await once(host, 'exit');
  assert.ok(notice?.operationId, '未到达保存确认断点');
  assert.equal(signal, 'SIGKILL');
  return notice;
}

const { root, operationId } = await interruptHost();
const original = join(root, 'vite-cut');
const journal = join(root, 'run.json');
const pending = json(journal);
assert.equal(pending.operations.at(-1).state, 'pending');
assert.equal(pending.revision, 0);
const report = { runId: pending.id, operationId, interrupted: 'project_save', checks: [] };

async function session(path, task) {
  const client = await connectConcat({ root });
  const call = async (tool, args = {}) => unpack(tool, await client.call(tool, { path, ...args }));
  try {
    const engine = await probe(client);
    await call('project_open');
    try {
      return await task(call, engine);
    } finally {
      await call('project_close', { save: false });
    }
  } finally {
    await client.close();
  }
}

async function recover(path, record) {
  const file = join(path, 'project.concat');
  const before = sha256(file);
  const calls = [];
  const result = await session(path, (call, engine) => reconcileSave(record, {
    operationId, plan, engineSha256: engine.binarySha256,
    files: {
      plan: sha256(join(root, 'plan.json')), index: sha256(join(root, 'index.json')),
      assets: { A: sha256(join(root, 'a.mp4')), B: sha256(join(root, 'b.mp4')), bed: sha256(join(root, 'bed.wav')) },
    },
  }, tool => {
    assert.ok(['timeline_read', 'project_get'].includes(tool), '恢复时只允许核对已保存状态');
    calls.push(tool);
    return call(tool);
  }));
  assert.equal(sha256(file), before, '恢复流程不应写回工程');
  assert.deepEqual(calls, ['timeline_read', 'project_get']);
  report.checks.push({
    status: result.status, calls, documentSha256: before, revision: result.record?.revision,
    conflicts: result.conflicts, changedClips: result.changedClips,
  });
  return result;
}

const first = await recover(original, pending);
assert.equal(first.status, 'recovered', JSON.stringify(first.conflicts));
assert.equal(first.record.revision, 1);
assert.equal(first.record.timeline.clips.length, 3);
assert.equal(first.record.timeline.durationFrames, 900);
assert.equal(first.record.timeline.gainKeys, 6);
writeJournal(journal, first.record);
const repeated = await recover(original, json(journal));
assert.equal(repeated.status, 'already-confirmed');
assert.deepEqual(repeated.record, first.record);

// Simulate an external user change after the save on a fresh copy only.
const edited = join(root, '已另行编辑');
cpSync(original, edited, { recursive: true, errorOnExist: true, force: false });
const clipId = pending.timeline.clips.find(clip => clip.kind === 'video' && clip.start === 15).id;
await session(edited, async call => {
  await call('edit_apply', { command: { op: 'updateClip', clipId, patch: { muted: true } } });
  await call('project_save');
});
const conflict = await recover(edited, pending);
assert.equal(conflict.status, 'conflict');
assert.deepEqual(conflict.changedClips.map(c => c.id), [clipId]);
const [change] = conflict.changedClips;
assert.deepEqual(change.after.timelineFrames, [450, 900]);
assert.equal(change.before.muted, false);
assert.equal(change.after.muted, true);
writeJournal(join(root, 'recovery.json'), report);
console.log('保存后强制断线、只读恢复、重复确认与冲突保护通过。保留 900 帧、3 个片段和 6 个音量关键点。');
