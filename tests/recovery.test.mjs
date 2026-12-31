import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fingerprintProject, reconcileSave, writeJournal } from '../packages/concat-adapter/recovery.mjs';
import { checkTimeline } from '../packages/concat-adapter/replay.mjs';
import plan from './fixtures/edit-plan.json' with { type: 'json' };

function fixture() {
  const summary = {
    project: { width: 1080, height: 1920, fps: 30 },
    timeline: { duration: 30, clips: [
      { id: 'c1', kind: 'video', media: 'm1', track: 'v', start: 0, end: 15, sourceStart: 0, duration: 15 },
      { id: 'c2', kind: 'video', media: 'm2', track: 'v', start: 15, end: 30, sourceStart: 0, duration: 15 },
      { id: 'c3', kind: 'audio', media: 'm3', track: 'a', start: 0, end: 30, sourceStart: 0, duration: 30 },
    ] },
  };
  const keys = plan.bgm.bgmGainDb.map(([frame, db]) => ({ at: frame * 23_520_000, value: 10 ** (db / 20) }));
  const document = {
    settings: { width: 1080, height: 1920 },
    project: { items: { c1: {}, c2: {}, c3: { sound: { volume: { keys } } } } },
  };
  const files = { plan: 'plan-hash', index: 'index-hash', assets: { A: 'a', B: 'b', bed: 'bed' } };
  const mediaIds = { A: 'm1', B: 'm2', bed: 'm3' };
  const record = {
    schemaVersion: 1, stage: 'project_save', revision: 0,
    engine: { binarySha256: 'engine' },
    operations: [{ id: 'batch', tool: 'edit_apply', state: 'done' }, { id: 'save', tool: 'project_save', state: 'pending' }],
    snapshot: fingerprintProject(document), mediaIds,
    timeline: structuredClone(checkTimeline(plan, summary, document, new Map(Object.entries(mediaIds)))),
    'plan.json': files.plan, 'index.json': files.index, assets: { ...files.assets },
  };
  const input = { operationId: 'save', plan, files, engineSha256: 'engine' };
  const calls = [];
  function read(tool) {
    calls.push(tool);
    if (tool === 'timeline_read') return summary;
    if (tool === 'project_get') return document;
    assert.fail(`unexpected call ${tool}`);
  }
  return { document, summary, record, input, calls, read };
}

test('save acknowledgement survives a second interruption without advancing twice', async t => {
  const root = mkdtempSync(join(tmpdir(), 'vite-cut journal-'));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  const file = join(root, 'run.json');
  const { record, input, read, calls, document } = fixture();
  writeJournal(file, record);
  document.canUndo = false;
  document.settings = { height: 1920, width: 1080 };
  const first = await reconcileSave(record, input, read);
  assert.equal(first.status, 'recovered');
  assert.equal(first.record.revision, 1);
  assert.equal(first.record.operations.at(-1).id, 'save');
  assert.equal(first.record.operations.at(-1).state, 'done');
  assert.deepEqual(JSON.parse(readFileSync(file)), record);
  writeJournal(file, first.record);
  const second = await reconcileSave(JSON.parse(readFileSync(file)), input, read);
  assert.equal(second.status, 'already-confirmed');
  assert.deepEqual(second.record, first.record);
  assert.deepEqual(readdirSync(root), ['run.json']);
  assert.deepEqual(calls, ['timeline_read', 'project_get', 'timeline_read', 'project_get']);
});

test('an unacknowledged edit, stale save ID or duplicate ID cannot trigger recovery', async () => {
  for (const invalidate of [
    r => { r.operations[0].state = 'pending'; },
    r => { r.operations[0].id = 'save'; },
    r => { r.operations[1].id = 'another'; },
    r => { r.operations[1].tool = 'edit_apply'; },
    r => { r.stage = 'failed'; },
    r => { delete r.snapshot; },
  ]) {
    const { record, input, calls, read } = fixture();
    invalidate(record);
    await assert.rejects(reconcileSave(record, input, read), /保存操作日志/);
    assert.equal(calls.length, 0);
  }
});

test('stale revisions, engine changes and different input bytes require review before reading', async () => {
  const { record, input, calls, read } = fixture();
  record.revision = 2;
  input.engineSha256 = 'new';
  input.files.assets.A = 'other';
  input.files.index = 'changed';
  input.files.plan = 'changed';
  const result = await reconcileSave(record, input, read);
  assert.equal(result.status, 'conflict');
  assert.deepEqual(result.conflicts, ['revision', 'engine', 'plan', 'index', 'assets']);
  assert.equal(calls.length, 0);
});

test('detect gain edits absent from the compact timeline, additions and removals', async () => {
  const { record, input, document, summary, read } = fixture();
  const { items } = document.project;
  items.c3.sound.volume.keys[1].value = 0.123;
  delete items.c2;
  items.c4 = { lane: 'v' };
  summary.timeline.clips[1].id = 'c4';
  const result = await reconcileSave(record, input, read);
  assert.equal(result.status, 'conflict');
  assert.deepEqual(result.changedClips.map(c => c.id), ['c2', 'c3', 'c4']);
  assert.equal(result.changedClips[0].after, null);
  assert.deepEqual(result.changedClips[1].before.timelineFrames, [0, 900]);
  assert.equal(result.changedClips[2].before, null);
  assert.equal(record.revision, 0);
});

test('a read error leaves the operation pending and never issues a write', async () => {
  const { record, input } = fixture();
  await assert.rejects(reconcileSave(record, input, tool => {
    assert.equal(tool, 'timeline_read');
    throw new Error('unavailable');
  }), /unavailable/);
  assert.equal(record.operations.at(-1).state, 'pending');
});
