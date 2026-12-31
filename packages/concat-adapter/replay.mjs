import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { compileGainPoints } from '../edit-plan/index.mjs';

export function unpack(name, result) {
  if (result.isError) {
    const detail = result.content?.find(block => block.type === 'text')?.text;
    throw new Error(`${name} 失败，${detail || JSON.stringify(result.structuredContent)}`);
  }
  if (!result.structuredContent) throw new Error(`${name} 缺少 structuredContent`);
  return result.structuredContent;
}

// The engine allocates clip IDs. Stage full sources without overlap, then use
// the returned IDs to trim, place and mix the clips in one undoable batch.
export function stageSources(plan, summary, mediaIds) {
  assert.notEqual(plan.schemaVersion, 2, 'v2 计划仅供校验和审片，暂不支持写入');
  const { tracks, clips } = summary.timeline;
  assert.equal(clips.length, 0, '仅允许在新建的空工程上回放');
  assert.ok(tracks.length >= 2, '需要画面轨和配乐轨');
  let cursor = 0;
  return [...plan.decisions, plan.bgm].map(decision => {
    const mediaId = mediaIds.get(decision.assetId);
    const source = summary.media.find(media => media.id === mediaId);
    const bed = decision === plan.bgm;
    assert.ok(source && source.kind === (bed ? 'audio' : 'video') && !source.placeholder, '导入素材类型不符或已离线');
    assert.ok(source.duration >= decision.sourceUs[1] / 1e6, '源区间超出实际素材');
    const start = bed ? 0 : cursor;
    cursor += Math.ceil(source.duration);
    return { op: 'addClip', mediaId, start, trackId: tracks.at(bed ? -1 : -2).id };
  });
}

export function cutAndMix(plan, staged, mediaIds) {
  const { fpsNum, fpsDen } = plan.timeline;
  const commands = [];
  const moves = [];
  const available = [...staged.timeline.clips];
  for (const decision of [...plan.decisions, plan.bgm]) {
    const index = available.findIndex(clip => clip.media === mediaIds.get(decision.assetId));
    assert.ok(index >= 0, `未找到素材 ${decision.assetId} 的片段`);
    const [{ id: clipId, duration }] = available.splice(index, 1);
    const [from, to] = decision.sourceUs.map(us => us / 1e6);
    const [start, end] = decision.timelineFrames;
    if (to < duration) commands.push({ op: 'trimClip', clipId, edge: 'end', delta: to - duration });
    if (from) commands.push({ op: 'trimClip', clipId, edge: 'start', delta: from });
    moves.push({ clipId, start: start * fpsDen / fpsNum });
    if (decision.keepSourceAudio === false) {
      commands.push({ op: 'updateClip', clipId, patch: { muted: true } });
    }
    if (decision === plan.bgm) {
      for (const [frame, value] of compileGainPoints(plan)) {
        commands.push({ op: 'setClipKey', clipId, property: 'volume', at: frame / (end - start), value });
      }
    }
  }
  assert.equal(available.length, 0, '存在计划以外的片段');
  commands.push({ op: 'moveClips', moves });
  return commands;
}

export function checkTimeline(plan, summary, document, mediaIds) {
  const { width, height, fpsNum, fpsDen, durationFrames } = plan.timeline;
  const { project, timeline } = summary;
  const fps = fpsNum / fpsDen;
  assert.deepEqual([project.width, project.height, project.fps], [width, height, fps]);
  assert.equal(Math.round(timeline.duration * fps), durationFrames);
  const { clips } = timeline;
  const video = clips.filter(clip => clip.kind === 'video');
  const [audio] = clips.filter(clip => clip.kind === 'audio');
  assert.equal(clips.length, plan.decisions.length + 1);
  assert.equal(video.length, plan.decisions.length);
  assert.ok(audio && !audio.muted && video.every(clip => clip.track !== audio.track));
  for (const [i, clip] of [...video, audio].entries()) {
    const decision = plan.decisions[i] ?? plan.bgm;
    assert.equal(clip.media, mediaIds.get(decision.assetId));
    assert.equal(clip.speed ?? 1, 1);
    assert.deepEqual([clip.start, clip.end].map(t => Math.round(t * fps)), decision.timelineFrames);
    // timeline_read rounds seconds to four decimals.
    const source = [clip.sourceStart, clip.sourceStart + clip.duration];
    assert.ok(source.every((t, k) => Math.abs(t * 1e6 - decision.sourceUs[k]) <= 101));
    if (clip.kind === 'video') assert.equal(!clip.muted, decision.keepSourceAudio);
  }
  // project_get exposes the original gain keys in Concat document ticks.
  const item = document.project.items[audio.id];
  const keys = item.sound.volume.keys;
  const expected = compileGainPoints(plan);
  assert.equal(keys.length, expected.length);
  keys.forEach(({ at, value }, i) => {
    const [frame, gain] = expected[i];
    assert.equal(Math.round((at - (item.offset ?? 0)) * fps / 705_600_000), frame);
    assert.ok(Math.abs(value - gain) < 1e-6, `配乐关键点 ${i} 增益不符`);
  });
  return { width, height, fps, durationFrames, clips, gainKeys: keys.length };
}

// Every status query follows the original job, including after cancellation.
export async function followExport(call, job, { timeoutMs = 180_000, pollMs = 300 } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const status = await call('export_status', { job });
    if (status.state !== 'running') {
      if (['done', 'cancelled'].includes(status.state)) return status;
      throw new Error(`导出任务 ${job} 异常，${JSON.stringify(status)}`);
    }
    await delay(pollMs);
  }
  throw new Error(`等待导出任务 ${job} 超时，未重复启动`);
}
