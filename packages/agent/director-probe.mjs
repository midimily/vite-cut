// A read-only experiment with the pinned Pi runtime. The host supplies two
// already selected reports. Both tracks start at timeline zero, at 1x speed.
// General EditPlan mapping, provider execution and writes belong to later stages.
import { readFileSync } from 'node:fs';
import lock from '../../upstreams.lock.json' with { type: 'json' };

const reviewScript = `
const cuts = await tools.sourceCuts();
const { speech, protectedRanges } = await tools.constraints();
if (!speech.length) return { status: "need_dialogue_review" };
const keep = speech.concat(protectedRanges);
const beats = await tools.pulses();
const blocked = [], candidates = [];
for (const cut of cuts) {
  const hit = keep.filter(s => s.range[0] <= cut.at && cut.at < s.range[1]);
  if (hit.length) {
    blocked.push({ cut: cut.id, atUs: cut.at, overlaps: hit.map(s => s.id) });
    continue;
  }
  let nearest;
  for (const beat of beats) {
    const offset = beat.at - cut.at;
    if (!nearest || Math.abs(offset) < Math.abs(nearest.offsetUs))
      nearest = { id: beat.id, offsetUs: offset };
  }
  candidates.push({ cut: cut.id, atUs: cut.at, nearestBeat: nearest ?? null });
}
return { status: candidates.length ? "review" : "no_safe_cut", blocked, candidates };
`;

function protectedIntervals(locks,duration) {
  if (!Number.isSafeInteger(duration) || duration <= 0 || duration > 60_000_000) {
    throw new Error('本实验只处理不超过 60 秒的共同预览区间');
  }
  return locks.map((range,i) => {
    if (!Array.isArray(range) || range.length !== 2 || !range.every(Number.isSafeInteger) ||
        range[0] < 0 || range[0] >= range[1] || range[1] > duration) throw new Error('锁定区间越界');
    return { id: 'lock-'+i, range:[...range] };
  });
}

export async function directorProbe(picture, bed, { signal, locks = [] } = {}) {
  const { shots, vad } = picture.results;
  const { beats } = bed.results;
  if ([shots, vad, beats].some(x => x?.status !== 'completed') ||
      !picture.media?.video || !picture.media.audio || !bed.media?.audio ||
      picture.concat !== lock.sources.concat.commit || bed.concat !== picture.concat) {
    throw new Error('缺少已验证的画面、原声或节拍分析结果');
  }
  const duration = Math.min(shots.durationUs, vad.durationUs, beats.durationUs);
  const protectedRanges = protectedIntervals(locks,duration);
  const values = {
    sourceCuts: shots.cuts.map((c,i) => ({ id: 'cut-'+i, at:c.atUs })).filter(c=>c.at < duration),
    constraints: { speech: vad.speechUs.map((range,i) => ({ id: 'speech-'+i, range:[...range] })), protectedRanges },
    pulses: beats.beats.map((b,i) => ({ id:'beat-'+i, at:b.atUs })).filter(b=>b.at < duration),
  };
  return runReview(values, duration, {pictureJob:picture.jobId,bedJob:bed.jobId}, signal);
}

// The scope rechecks current grants and source digests on every read.
// Only the points and protected ranges are passed into QuickJS.
export async function reviewIndex(scope, pictureId, bedId, {locks=[],signal}={}) {
  const index = await scope.read(signal);
  const picture = index.assets.find(a=>a.id===pictureId && a.kind==='video');
  const bed = index.assets.find(a=>a.id===bedId && a.kind==='audio');
  if (picture?.analyses.shots?.status!=='completed' || picture.analyses.vad?.status!=='completed' ||
      picture.analyses.timestamps?.status!=='completed' || bed?.analyses.beats?.status!=='completed') {
    throw new Error('缺少所选范围内的镜头、语音或节拍');
  }
  const duration = Math.min(picture.durationUs,bed.durationUs);
  const protectedRanges = protectedIntervals(locks,duration);
  const points = (asset,type) => asset.events.filter(e=>e.type===type && e.atUs<duration)
    .map(e=>({id:e.id,at:e.atUs}));
  const speech = picture.events.filter(e=>['speech','dialogue'].includes(e.type) && e.sourceUs[0]<duration)
    .map(e=>({id:e.id,range:e.sourceUs}));
  const values = {sourceCuts:points(picture,'cut'),pulses:points(bed,'beat'),constraints:{speech,protectedRanges}};
  return runReview(values,duration,{ projectId:index.projectId,pictureId,bedId },signal);
}

async function runReview(values, duration, origins, signal) {
  if (Buffer.byteLength(JSON.stringify(values)) > 128 * 1024) throw new Error('预览证据超出限制');
  const marker = new URL('../../.local/pi/.vite-cut-commit', import.meta.url);
  if (readFileSync(marker, 'utf8').trim() !== lock.sources.pi.commit) throw new Error('Pi 快照不符');
  const { CodemodeSandbox } = await import('../../.local/pi/packages/codemode/dist/index.js');
  const calls = [];
  const sandbox = new CodemodeSandbox({
    timeoutMs: 4000, memoryLimitBytes: 8 * 1024 * 1024,
    tools: Object.entries(values).map(([name, data]) => ({ name, execute() {
      if (calls.length >= 3) throw new Error('超出只读查询预算');
      calls.push(name);
      return data;
    } })),
  });
  try {
    const result = await sandbox.execute(reviewScript, { signal });
    if (!result.ok) throw new Error(result.error.message);
    return { implementation: 'fixed-script', pi: lock.sources.pi.commit,
      ...origins, durationUs: duration,
      calls, protectedRanges:values.constraints.protectedRanges, review: result.value };
  } finally {
    await sandbox.close();
  }
}
