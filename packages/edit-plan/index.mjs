import { isDeepStrictEqual } from 'node:util';
import { validateIndexV2 } from '../media-index/contract.mjs';

function check(condition, message) {
  if (!condition) throw new Error(message);
}

const natural = n => Number.isSafeInteger(n) && n >= 0;
const positive = n => natural(n) && n > 0;
const text = s => typeof s === 'string' && s.trim().length > 0;
const overlaps = ([a, b], [c, d]) => a < d && c < b;

function record(value, keys, path) {
  check(value && typeof value === 'object' && !Array.isArray(value), `${path}: expected object`);
  for (const key of keys) check(Object.hasOwn(value, key), `${path}.${key}: missing`);
  for (const key of Object.keys(value)) check(keys.includes(key), `${path}.${key}: unsupported`);
}

function range(pair, limit, path) {
  check(Array.isArray(pair) && pair.length === 2 && pair.every(natural)
    && pair[0] < pair[1] && pair[1] <= limit, `${path}: expected 0 <= start < end <= ${limit}`);
}

function registerId(ids, id, path) {
  check(text(id) && /^[A-Za-z0-9_-]+$/.test(id) && !ids.has(id), `${path}: invalid or duplicate ID`);
  ids.add(id);
}

export function validateAssetIndex(index) {
  if (index?.schemaVersion === 2) return validateIndexV2(index);
  record(index, ['schemaVersion', 'analysisVersion', 'timeBase', 'assets'], 'index');
  check(index.schemaVersion === 1 && text(index.analysisVersion), 'index: invalid version');
  check(isDeepStrictEqual(index.timeBase, [1, 1_000_000]), 'index.timeBase: expected microseconds');
  check(Array.isArray(index.assets) && index.assets.length, 'index.assets: empty');
  const ids = new Set();
  const evidence = new Set();
  for (const [i, asset] of index.assets.entries()) {
    const path = `assets[${i}]`;
    record(asset, ['id', 'kind', 'durationUs', 'events'], path);
    registerId(ids, asset.id, path);
    check(['video', 'audio'].includes(asset.kind), `${path}.kind: unsupported`);
    check(positive(asset.durationUs), `${path}.durationUs: invalid`);
    check(Array.isArray(asset.events), `${path}.events: expected array`);
    for (const [j, event] of asset.events.entries()) {
      const at = `${path}.events[${j}]`;
      record(event, ['id', 'sourceUs', 'frameUs', 'facts', 'inferences'], at);
      registerId(evidence, event.id, at);
      range(event.sourceUs, asset.durationUs, `${at}.sourceUs`);
      const [start, end] = event.sourceUs;
      const frames = event.frameUs;
      check(Array.isArray(frames) && (asset.kind === 'video' ? frames.length > 0 : frames.length === 0)
        && frames.every((t, k) => natural(t) && t >= start && t < end && (!k || t > frames[k - 1])),
      `${at}.frameUs: invalid evidence timestamps`);
      check(Array.isArray(event.facts) && event.facts.length && event.facts.every(text), `${at}.facts: invalid`);
      check(Array.isArray(event.inferences) && event.inferences.every(text), `${at}.inferences: invalid`);
    }
  }
  return index;
}

export function compileGainPoints(plan) {
  const { timelineFrames, bgmGainDb } = plan.bgm;
  const [start, end] = timelineFrames;
  check(Array.isArray(bgmGainDb) && bgmGainDb.length, 'bgm.bgmGainDb: empty');
  return bgmGainDb.map((point, i) => {
    const path = `bgm.bgmGainDb[${i}]`;
    check(Array.isArray(point) && point.length === 2, `${path}: expected [frame, dB]`);
    const [frame, db] = point;
    check(natural(frame) && start <= frame && frame < end && (!i || frame > bgmGainDb[i - 1][0]),
      `${path}: frame outside clip or not strictly increasing`);
    check(Number.isFinite(db), `${path}: invalid dB`);
    const gain = 10 ** (db / 20);
    check(Number.isFinite(gain) && gain > 0, `${path}: invalid gain`);
    return [frame - start, gain];
  });
}

// Compare the source mapping on the locked portion only. Trims outside it are allowed.
function lockedSlice(plan, [start, end]) {
  const { fpsNum, fpsDen } = plan.timeline;
  function slice(clip) {
    const [from, to] = clip.timelineFrames;
    const offset = clip.sourceUs === null ? null :
      BigInt(clip.sourceUs[0]) * BigInt(fpsNum) - BigInt(from) * BigInt(fpsDen) * 1_000_000n;
    return [Math.max(start, from), Math.min(end, to), clip.assetId, clip.evidenceId, offset, clip.keepSourceAudio];
  }
  const touches = clip => overlaps(clip.timelineFrames, [start, end]);
  const video = plan.decisions.filter(touches).map(slice);
  if (!touches(plan.bgm)) return { video };

  // Include the neighboring keys that determine interpolation inside the lock.
  const keys = plan.bgm.bgmGainDb;
  const gain = keys.filter((_, i) => (i === 0 || keys[i - 1][0] < end)
    && (i === keys.length - 1 || keys[i + 1][0] > start));
  return { video, audio: slice(plan.bgm), gain };
}

export function validateEditPlan(plan, index, { baseRevision, previousPlan } = {}) {
  validateAssetIndex(index);
  record(plan, ['schemaVersion', 'baseRevision', 'timeline', 'decisions', 'bgm', 'lockedRanges'], 'plan');
  check(plan.schemaVersion === index.schemaVersion, 'plan.schemaVersion: unsupported');
  check(natural(baseRevision) && plan.baseRevision === baseRevision, 'plan.baseRevision: stale or missing');
  check(baseRevision === 0 || previousPlan, 'previousPlan: required for existing projects');
  const timeline = plan.timeline;
  record(timeline, ['width', 'height', 'fpsNum', 'fpsDen', 'durationFrames'], 'timeline');
  check(Object.values(timeline).every(positive), 'timeline: expected positive integers');
  const { durationFrames, fpsNum, fpsDen } = timeline;
  const assets = new Map(index.assets.map(asset => [asset.id, asset]));

  function validateClip(clip, kind, path) {
    const control = kind === 'video' ? 'keepSourceAudio' : 'bgmGainDb';
    record(clip, ['assetId', 'evidenceId', 'reason', 'sourceUs', 'timelineFrames', control], path);
    const asset = assets.get(clip.assetId);
    if (index.schemaVersion === 2 && kind === 'video' && asset?.kind === 'image') {
      check(clip.sourceUs===null && clip.keepSourceAudio===false, `${path}: image has no source time or audio`);
      check(asset.events[0].id === clip.evidenceId, `${path}.evidenceId: image mismatch`);
      check(text(clip.reason), `${path}.reason: missing explanation`);
      range(clip.timelineFrames, durationFrames, `${path}.timelineFrames`);
      return;
    }
    check(asset?.kind === kind, `${path}.assetId: expected indexed ${kind}`);
    check(text(clip.reason), `${path}.reason: missing explanation`);
    range(clip.sourceUs, asset.durationUs, `${path}.sourceUs`);
    range(clip.timelineFrames, durationFrames, `${path}.timelineFrames`);
    const [a, b] = clip.sourceUs;
    const [from, to] = clip.timelineFrames;
    // Both source boundaries may be rounded to the nearest microsecond.
    const error = BigInt(b - a) * BigInt(fpsNum) - BigInt(to - from) * BigInt(fpsDen) * 1_000_000n;
    check(error >= -BigInt(fpsNum) && error <= BigInt(fpsNum), `${path}: duration mismatch`);
    const event = asset.events.find(e => e.id === clip.evidenceId);
    if (index.schemaVersion === 2) {
      check(kind === 'audio' ? event?.type === 'audio' : ['shot','dialogue','speech'].includes(event?.type),
        `${path}.evidenceId: not a clip reference`);
      if (clip.keepSourceAudio) check(asset.media.audio, `${path}: source has no audio`);
    }
    check(event && overlaps(clip.sourceUs, event.sourceUs)
      && (kind === 'audio' || event.frameUs.some(t => a <= t && t < b)),
    `${path}.evidenceId: no evidence in selected source range`);
    if (kind === 'video') check(typeof clip.keepSourceAudio === 'boolean', `${path}.keepSourceAudio: expected boolean`);
  }

  check(Array.isArray(plan.decisions), 'decisions: expected array');
  let cursor = 0;
  for (const [i, clip] of plan.decisions.entries()) {
    validateClip(clip, 'video', `decisions[${i}]`);
    check(clip.timelineFrames[0] === cursor, `decisions[${i}]: gap or overlap at frame ${cursor}`);
    cursor = clip.timelineFrames[1];
  }
  check(cursor === durationFrames, 'decisions: incomplete timeline');
  validateClip(plan.bgm, 'audio', 'bgm');
  compileGainPoints(plan);
  check(Array.isArray(plan.lockedRanges), 'lockedRanges: expected array');
  for (const [i, lock] of plan.lockedRanges.entries()) {
    range(lock, durationFrames, `lockedRanges[${i}]`);
    check(!i || plan.lockedRanges[i - 1][1] <= lock[0], 'lockedRanges: unordered or overlapping');
  }

  for (const lock of previousPlan?.lockedRanges ?? []) {
    check(plan.lockedRanges.some(([a, b]) => a <= lock[0] && b >= lock[1]), 'lockedRanges: cannot remove lock');
    check(isDeepStrictEqual(previousPlan.timeline, timeline)
      && isDeepStrictEqual(lockedSlice(previousPlan, lock), lockedSlice(plan, lock)),
    `lockedRanges: protected frames [${lock}) changed`);
  }
  return plan;
}
