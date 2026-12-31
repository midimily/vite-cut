// Reopen a *copy* of a local fixed-plan run created by the previous engine.
// No edit, import, save or migration is permitted on the original folder.
import assert from 'node:assert/strict';
import { copyFileSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { validateEditPlan } from '../../packages/edit-plan/index.mjs';
import { connectConcat } from '../../packages/concat-adapter/client.mjs';
import { probe } from '../../packages/concat-adapter/probe.mjs';
import { checkTimeline, unpack } from '../../packages/concat-adapter/replay.mjs';
import { writeJournal } from '../../packages/concat-adapter/recovery.mjs';
import { sha256 } from './media.mjs';

const runs = resolve(import.meta.dirname, '../../.local/runs');
const [id, ...more] = process.argv.slice(2);
if (!/^离线 回放-[a-zA-Z0-9]{6}$/.test(id) || more.length) {
  throw new Error('请提供 .local/runs 下的固定计划目录名，例如 "离线 回放-9wz5T5"');
}
const source = join(runs, id);
const input = name => {
  const file = join(source, name);
  assert.ok(lstatSync(file).isFile() && realpathSync(file) === file, '输入必须是本次回放内的普通文件');
  return file;
};
const json = name => JSON.parse(readFileSync(input(name), 'utf8'));
const run = json('run.json');
assert.equal(run.mode, 'fixed-plan');
assert.equal(run.stage, 'complete');
const plan = validateEditPlan(json('plan.json'), json('index.json'), { baseRevision: 0 });
for (const name of ['plan.json', 'index.json']) assert.equal(sha256(input(name)), run[name]);
const files = { A: 'a.mp4', B: 'b.mp4', bed: 'bed.wav' };
for (const [key, name] of Object.entries(files)) assert.equal(sha256(input(name)), run.assets[key]);

const root = mkdtempSync(join(runs, '兼容 回放-'));
const path = join(root, 'vite-cut');
mkdirSync(path);
for (const name of ['project.concat', 'concat.json']) {
  copyFileSync(input('vite-cut/' + name), join(path, name));
}
for (const name of Object.values(files)) copyFileSync(input(name), join(root, name));
const before = sha256(join(path, 'project.concat'));
const client = await connectConcat({ root });
const read = async tool => unpack(tool, await client.call(tool, { path }));
try {
  const engine = await probe(client);
  await read('project_open');
  const summary = await read('timeline_read');
  const document = await read('project_get');
  const timeline = checkTimeline(plan, summary, document, new Map(Object.entries(run.mediaIds)));
  assert.deepEqual(timeline, run.timeline);
  assert.equal(engine.toolSchemasSha256, run.engine.toolSchemasSha256);
  for (const [asset, name] of Object.entries(files)) {
    const media = summary.media.find(entry => entry.id === run.mediaIds[asset]);
    assert.ok(media && !media.placeholder, '素材未连接');
    const target = resolve(path, media.path);
    assert.ok([join(source, name), join(root, name)].includes(target), '引用了未知素材');
    assert.equal(sha256(target), run.assets[asset]);
  }
  unpack('project_close', await client.call('project_close', { path, save: false }));
  assert.equal(sha256(input('vite-cut/project.concat')), before);
  assert.equal(sha256(join(path, 'project.concat')), before);
  writeJournal(join(root, 'reopen.json'), {
    sourceRun: run.id, sourceBinary: run.engine.binarySha256, targetBinary: engine.binarySha256,
    durationFrames: timeline.durationFrames, clips: timeline.clips.length, gainKeys: timeline.gainKeys,
    projectSha256: before, schemaMatches: true, saved: false,
  });
  console.log(root);
  console.log('旧工程副本重开成功，素材、时间线、关键点及工程文件摘要一致');
} finally {
  await client.close();
}
