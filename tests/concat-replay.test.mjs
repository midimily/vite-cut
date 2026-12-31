import assert from 'node:assert/strict';
import test from 'node:test';
import { cutAndMix, followExport, stageSources, unpack } from '../packages/concat-adapter/replay.mjs';
import plan from './fixtures/edit-plan.json' with { type: 'json' };

const ids = new Map([['A', 'm6'], ['B', 'm7'], ['bed', 'm8']]);
const empty = {
  timeline: { clips: [], tracks: [{ id: 't3' }, { id: 't2' }] },
  media: [...ids.values()].map((id, i) => ({
    id, kind: i === 2 ? 'audio' : 'video', duration: i === 2 ? 30 : 16,
  })),
};
const staged = { timeline: { clips: [
  { id: 'c9', media: 'm6', duration: 16 },
  { id: 'c11', media: 'm8', duration: 30 },
  { id: 'c10', media: 'm7', duration: 16 },
] } };

test('stage on separate lanes and use returned clip IDs for one cut and mix batch', () => {
  assert.deepEqual(stageSources(plan, empty, ids), [
    { op: 'addClip', mediaId: 'm6', trackId: 't3', start: 0 },
    { op: 'addClip', mediaId: 'm7', trackId: 't3', start: 16 },
    { op: 'addClip', mediaId: 'm8', trackId: 't2', start: 0 },
  ]);
  const commands = cutAndMix(plan, staged, ids);
  assert.deepEqual(commands.filter(cmd => cmd.op === 'trimClip').map(c => [c.clipId, c.edge, c.delta]),
    [['c9', 'end', -1], ['c10', 'end', -1]]);
  const gains = commands.filter(cmd => cmd.op === 'setClipKey');
  assert.equal(gains.length, 6);
  assert.deepEqual(gains[2], { op: 'setClipKey', clipId: 'c11', property: 'volume', at: 240 / 900, value: 10 ** -0.8 });
  assert.deepEqual(commands.at(-1).moves.map(m => [m.clipId, m.start]), [['c9', 0], ['c10', 15], ['c11', 0]]);
});

test('reject nonempty projects, short sources and unexpected staged clips', () => {
  assert.throws(() => stageSources(plan, staged, ids), /空工程/);
  const short = structuredClone(empty);
  short.media[0].duration = 14.98;
  assert.throws(() => stageSources(plan, short, ids), /实际素材/);
  const extra = structuredClone(staged);
  extra.timeline.clips.push({ id: 'other' });
  assert.throws(() => cutAndMix(plan, extra, ids), /计划以外/);
});

test('MCP errors take precedence even if a result contains structured data', () => {
  assert.throws(() => unpack('edit_apply', {
    isError: true, content: [{ type: 'text', text: 'locked' }], structuredContent: {},
  }), /edit_apply.*locked/);
  assert.throws(() => unpack('project_open', { content: [] }), /structuredContent/);
});

test('follow the original job through cancellation and never restart a timed-out export', async () => {
  const requests = [];
  const options = { pollMs: 0, timeoutMs: 1000 };
  const result = await followExport(async (tool, args) => {
    requests.push([tool, args]);
    return { state: requests.length === 1 ? 'running' : 'cancelled' };
  }, 'j1', options);
  assert.equal(result.state, 'cancelled');
  assert.deepEqual(requests, Array(2).fill(['export_status', { job: 'j1' }]));
  await assert.rejects(followExport(() => assert.fail(), 'j2', { timeoutMs: 0 }), /j2.*超时/);
  await assert.rejects(followExport(async () => ({ state: 'failed' }), 'j3'), /j3.*failed/);
});
