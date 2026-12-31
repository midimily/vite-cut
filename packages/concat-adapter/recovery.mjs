import { createHash, randomUUID } from 'node:crypto';
import { renameSync, writeFileSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { checkTimeline } from './replay.mjs';

// A killed host must leave either the previous journal or the new one, never
// partially written JSON. Keep the temporary file on the same filesystem.
export function writeJournal(file, record) {
  const tmp = `${file}.${randomUUID()}.tmp`;
  writeFileSync(tmp, JSON.stringify(record, null, 2) + '\n', { flag: 'wx', flush: true, mode: 0o600 });
  renameSync(tmp, file);
}

function digest(value) {
  const canonical = JSON.stringify(value, (_, v) => {
    if (v == null || Array.isArray(v) || typeof v !== 'object') return v;
    return Object.fromEntries(Object.keys(v).sort().map(key => [key, v[key]]));
  });
  return createHash('sha256').update(canonical).digest('hex');
}

// The compact timeline omits keyframe values and some document fields.
// Exclude session-only undo/redo flags, but retain the full persisted state.
export function fingerprintProject({ project, settings }) {
  if (!project?.items || !settings) throw new Error('无法核对工程文档和设置');
  return {
    sha256: digest({ project, settings }),
    items: Object.fromEntries(Object.entries(project.items).map(([id, item]) => [id, digest(item)])),
  };
}

function describeClip(clips, id, fps) {
  const clip = clips.find(item => item.id === id);
  if (!clip) return null;
  return {
    mediaId: clip.media, muted: !!clip.muted,
    timelineFrames: [clip.start, clip.end].map(t => Math.round(t * fps)),
  };
}

// The caller opens the authorized project in a fresh session and supplies
// freshly calculated input hashes. Never replay, save or close from here.
export async function reconcileSave(record, { operationId, plan, files, engineSha256 }, read) {
  const op = record.operations?.at(-1);
  const pending = op?.state === 'pending' && record.stage === 'project_save';
  const confirmed = op?.state === 'done' && record.stage === 'recovered';
  if (record.schemaVersion !== 1 || !operationId || op?.id !== operationId || op.tool !== 'project_save'
    || (!pending && !confirmed) || !record.snapshot?.sha256 || !record.timeline || !record.mediaIds
    || record.operations.slice(0, -1).some(entry => entry.state !== 'done' || entry.id === operationId)) {
    throw new Error('保存操作日志不完整或状态不匹配，拒绝自动恢复');
  }

  const conflicts = [];
  if (!Number.isSafeInteger(plan.baseRevision) || plan.baseRevision < 0 ||
    record.revision !== plan.baseRevision + Number(confirmed)) conflicts.push('revision');
  if (!engineSha256 || engineSha256 !== record.engine?.binarySha256) conflicts.push('engine');
  if (!files.plan || files.plan !== record['plan.json']) conflicts.push('plan');
  if (!files.index || files.index !== record['index.json']) conflicts.push('index');
  if (!files.assets || !isDeepStrictEqual(files.assets, record.assets)) conflicts.push('assets');
  if (conflicts.length) return { status: 'conflict', conflicts };

  const summary = await read('timeline_read');
  const document = await read('project_get');
  const actual = fingerprintProject(document);
  if (actual.sha256 !== record.snapshot.sha256) {
    const before = record.snapshot.items;
    const ids = new Set([...Object.keys(before), ...Object.keys(actual.items)]);
    const changedClips = [...ids].filter(id => before[id] !== actual.items[id]).map(id => ({
      id,
      before: describeClip(record.timeline.clips, id, record.timeline.fps),
      after: describeClip(summary.timeline.clips, id, summary.project.fps),
    }));
    return { status: 'conflict', conflicts: ['project'], changedClips, actualSha256: actual.sha256 };
  }
  const timeline = checkTimeline(plan, summary, document, new Map(Object.entries(record.mediaIds)));
  if (!isDeepStrictEqual(timeline, record.timeline)) return { status: 'conflict', conflicts: ['timeline'] };
  if (confirmed) return { status: 'already-confirmed', record };

  // Confirm the same operation ID once, even if a second disconnect occurs
  // before the caller atomically replaces its journal.
  const next = structuredClone(record);
  next.operations.at(-1).state = 'done';
  next.revision++;
  next.stage = 'recovered';
  return { status: 'recovered', record: next };
}
