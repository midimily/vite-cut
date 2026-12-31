import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { connectConcat } from '../../packages/concat-adapter/client.mjs';
import { probe } from '../../packages/concat-adapter/probe.mjs';
import { checkTimeline, cutAndMix, followExport, stageSources, unpack } from '../../packages/concat-adapter/replay.mjs';
import { fingerprintProject, writeJournal } from '../../packages/concat-adapter/recovery.mjs';
import { validateEditPlan } from '../../packages/edit-plan/index.mjs';
import lock from '../../upstreams.lock.json' with { type: 'json' };
import plan from '../fixtures/edit-plan.json' with { type: 'json' };
import index from '../fixtures/asset-index.json' with { type: 'json' };
import { checkAudio } from './check-audio.mjs';
import { checkCut, checkExport, makeAssets, mediaTools, sha256 } from './media.mjs';

const { values } = parseArgs({ options: {
  export: { type: 'boolean' }, 'interrupt-after-save': { type: 'boolean' },
} });
if (values['interrupt-after-save'] && (!process.send || values.export)) {
  throw new Error('断线注入仅用于恢复测试子进程');
}
validateEditPlan(plan, index, { baseRevision: 0 });
const tools = mediaTools();
const runs = resolve(import.meta.dirname, '../../.local/runs');
mkdirSync(runs, { recursive: true });
const root = mkdtempSync(join(runs, '离线 回放-'));
const name = 'vite-cut';
const path = join(root, name);
const record = {
  schemaVersion: 1, id: randomUUID(), startedAt: new Date().toISOString(),
  mode: 'fixed-plan', model: null, cost: 0, revision: 0,
  commits: { pi: lock.sources.pi.commit, concat: lock.sources.concat.commit },
  node: process.version, tools, operations: [], exportRequested: !!values.export,
};
function checkpoint(stage) {
  record.stage = stage;
  writeJournal(join(root, 'run.json'), record);
}

let client;
async function connect() {
  client = await connectConcat({ root });
  record.engine = await probe(client);
  if (!record.engine.schemaMatches) console.warn('工具结构已变化，需审查差异');
}

async function call(tool, args = { path }) {
  const op = { id: randomUUID(), tool, state: 'pending' };
  record.operations.push(op);
  checkpoint(tool);
  const result = await client.call(tool, args);
  const data = unpack(tool, result);
  if (tool === 'project_save' && values['interrupt-after-save']) {
    // The engine has saved, but the host has not persisted its acknowledgement.
    process.send({ stage: tool, root, operationId: op.id });
    await new Promise((_, reject) => setTimeout(() => reject(new Error('未收到断线信号')), 10_000));
  }
  if (tool === 'preview_frame') {
    const image = result.content.find(block => block.type === 'image' && block.mimeType === 'image/png');
    assert.ok(image, 'preview_frame 未返回 PNG');
    const bytes = Buffer.from(image.data, 'base64');
    assert.equal(bytes.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
    assert.equal(bytes.readUInt32BE(16), args.width);
    assert.equal(bytes.readUInt32BE(20), args.height);
    writeFileSync(join(root, `frame-${args.time}.png`), bytes);
  }
  op.state = 'done';
  if (data.job) op.job = data.job;
  return data;
}

async function exportTest() {
  const start = async filename => {
    const { job } = await call('export_start', { path, output: join(root, filename), codec: 'h264' });
    assert.ok(job, '缺少导出任务 ID');
    return job;
  };
  const cancelled = await start('cancel.mp4');
  await call('export_cancel', { job: cancelled });
  record.cancel = await followExport(call, cancelled);
  assert.equal(record.cancel.state, 'cancelled');
  const job = await start('draft.mp4');
  record.export = await followExport(call, job);
  assert.equal(record.export.state, 'done');
  const video = join(root, 'draft.mp4');
  checkpoint('decode');
  record.decoded = checkExport(video, plan.timeline);
  record.cuts = checkCut(video, plan);
  record.mix = checkAudio(video);
  console.log(`导出解码通过，${record.decoded.video.nb_read_frames} 帧，校准音降低 ${record.mix.duckDb.toFixed(2)} dB`);
}

async function replay() {
  console.log(root);
  checkpoint('fixtures');
  const files = makeAssets(root);
  record.assets = Object.fromEntries(Object.entries(files).map(([id, file]) => [id, sha256(file)]));
  for (const [file, data] of [['plan.json', plan], ['index.json', index]]) {
    writeFileSync(join(root, file), JSON.stringify(data, null, 2) + '\n');
    record[file] = sha256(join(root, file));
  }
  await connect();
  const { width, height, fpsNum: rateNum, fpsDen: rateDen } = plan.timeline;
  let summary = await call('project_create', { location: root, name, video: { width, height, rateNum, rateDen } });
  const mediaIds = new Map();
  for (const [id, file] of Object.entries(files)) {
    summary = await call('media_import', { path, file });
    assert.ok(summary.createdId, `导入 ${id} 未返回媒体 ID`);
    mediaIds.set(id, summary.createdId);
  }
  record.mediaIds = Object.fromEntries(mediaIds);
  const batch = commands => call('edit_apply', { path, command: { op: 'batch', commands } });
  const staged = await batch(stageSources(plan, summary, mediaIds));
  await batch(cutAndMix(plan, staged, mediaIds));
  const readBack = async ({ beforeSave = false } = {}) => {
    const timeline = await call('timeline_read');
    const document = await call('project_get');
    if (beforeSave) record.snapshot = fingerprintProject(document);
    return checkTimeline(plan, timeline, document, mediaIds);
  };
  record.timeline = await readBack();
  const undone = await call('edit_undo');
  assert.deepEqual(undone.timeline, staged.timeline);
  await call('edit_redo');
  assert.deepEqual(await readBack({ beforeSave: true }), record.timeline);
  await call('project_save');
  record.revision = 1;
  await call('project_close', { path, save: false });
  await client.close();
  client = undefined;

  // Use a new engine process. Never replay edits to reconstruct the saved draft.
  await connect();
  await call('project_open');
  assert.deepEqual(await readBack(), record.timeline);
  console.log('撤销、重做、保存、跨进程重开通过，时间线与音量关键点一致');
  for (const time of [9, 16]) {
    await call('preview_frame', { path, time, width: 270, height: 480 });
  }
  if (values.export) await exportTest();
  await call('project_close', { path, save: false });
}

try {
  await replay();
  checkpoint('complete');
} catch (error) {
  record.failure = { stage: record.stage, message: error.message };
  checkpoint('failed');
  console.error(error);
  process.exitCode = 1;
} finally {
  await client?.close();
}
