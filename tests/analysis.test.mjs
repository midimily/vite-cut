import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import test from 'node:test';
import { selection } from '../packages/concat-adapter/analysis.mjs';
import { addEngine } from '../scripts/build-engine.mjs';
import { modelFile, checkModel } from '../scripts/whisper.mjs';
import { charError, points, speechScore } from './e2e/analysis-metrics.mjs';
import { directorProbe } from '../packages/agent/director-probe.mjs';

test('分析包单独锁定 Concat 依赖，不改变原剪辑进程的锁条目', () => {
  const manifest = readFileSync(new URL('../native/analysis/Cargo.toml', import.meta.url), 'utf8');
  const original = 'version = 4\n';
  const lock = addEngine(original, manifest, 'vite-cut-analysis');
  assert.match(lock, /name = "vite-cut-analysis"/);
  assert.match(lock, /"concat-footage"/);
  assert.match(lock, /"concat-speech"/);
  assert.doesNotMatch(lock, /vite-cut-engine/);
  assert.throws(() => addEngine(original,manifest));
  assert.throws(() => addEngine(lock,manifest,'vite-cut-analysis'));
});

test('任务冻结素材映射，拒绝路径、重复 ID、越权选择和播放列表', () => {
  const assets = [{ assetId:'A', file:'样本.MOV' }];
  const selected = selection(assets);
  assert.equal(selected('A').extension, 'mov');
  assets[0].file = 'changed.mov';
  assets.push({ assetId:'B', file:'b.mov' });
  assert.match(selected('A').file, /样本.MOV$/);
  assert.throws(() => selected('B'));
  assert.throws(() => selected('../A'));
  assert.throws(() => selection([...assets,assets[0]]));
  assert.throws(() => selection([{assetId:'a',file:'list.m3u8'}]));
});

test('多语 Whisper 模型禁止路径注入和不匹配权重', async t => {
  const dir = mkdtempSync(join(tmpdir(),'vite-cut-whisper-'));
  t.after(() => rmSync(dir, { recursive:true, force:true }));
  for (const id of ['base.en','../secret','constructor']) assert.throws(() => modelFile(id,dir));
  const file = modelFile('base',dir);
  writeFileSync(file,'invalid');
  await assert.rejects(checkModel(file,'base'),/摘要/);
});

test('拍点一对一匹配，重复强拍扣分，语音按 20ms 统计，转写按字符计错', () => {
  const result = points([50,60,155],[55,155,999],10);
  assert.equal(result.hits,2);
  assert.equal(result.f1,2/3);
  assert.equal(points([], [500], 50).maxErrorUs, null);
  assert.equal(speechScore([[0,20000]],[[0,40000]],40000).f1,2/3);
  assert.equal(charError('一家人，吃饭。','一家人吃饭'),0);
  assert.equal(charError('甲 丙丁','甲乙丙丁'),0.25);
});

test('只读 Pi 实验拒绝把缺失分析当作空白素材', async () => {
  await assert.rejects(directorProbe({results:{}},{results:{}}),/缺少/);
});
