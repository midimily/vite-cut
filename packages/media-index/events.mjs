import { evidenceId, interval } from './contract.mjs';

// Greatest displayed PTS at or before the requested instant, including VFR holds.
export function displayedAt(pts, at) {
  let lo = 0, hi = pts.length;
  while (lo < hi) {
    const mid = Math.floor((lo + hi)/2);
    if (pts[mid] <= at) lo = mid+1;
    else hi = mid;
  }
  return pts[lo-1];
}

// Always keep raw words. Converting the entire sentence preserves context.
// Only align converted characters to words when the transform kept the count.
function utterances(record, speech, duration) {
  const words = record.words;
  const search = Array.from(record.searchText ?? '');
  const aligned = search.length === Array.from(words.map(w=>w.text).join('')).length;
  let offset = 0, group = [], from, to, startChar;
  const out = [];
  function finish() {
    if (!group.length) return;
    const raw = group.map(w=>w.text).join('');
    const overlaps = speech.filter(([a,b])=>a<to && b>from);
    // Protect even a punctuation pause inside a sentence. A VAD boundary is
    // only a conservative listening window, not a word-accurate edit point.
    const bounds = [Math.max(0, Math.min(from, overlaps[0]?.[0] ?? from)),
      Math.min(duration, Math.max(to, overlaps.at(-1)?.[1] ?? to))];
    if (interval(bounds, duration)) out.push({ bounds, data: { raw,
      searchText: aligned ? search.slice(startChar,offset).join('') : raw,
      words:group, wordTimesExact:record.wordTimesExact, reviewRequired:true } });
    group = [];
  }
  for (const word of words) {
    const anchor = word.anchorUs;
    if (group.length && anchor-to > 700_000) finish();
    if (!group.length) { from=anchor; to=anchor; startChar=offset; }
    offset += Array.from(word.text).length;
    group.push(word);
    to = Math.max(to,word.sourceUs?.[1] ?? anchor);
    if (/[。！？.!?]$/u.test(word.text)) finish();
  }
  finish();
  return out;
}

export function materialize(projectId, asset, media, entries, notes) {
  const done = name => entries[name]?.record.status === 'completed' ? entries[name].record : undefined;
  const shots = done('shots'), voice = done('vad'), transcript = done('whisper');
  const pts = done('timestamps')?.frameUs ?? [];
  const durationUs = asset.kind === 'image' ? null :
    (asset.kind === 'video' ? shots?.durationUs : voice?.durationUs) ?? media.durationUs;
  const analyses = Object.fromEntries(Object.entries(entries).map(([name,{key,record}])=>[name,{
    key, status:record.status, reason:record.reason ?? null, model:record.model ?? null,
    modelSha256:record.modelSha256 ?? null,
    stream: (['shots','timestamps'].includes(name) ? media.video :
      ['vad','whisper','beats'].includes(name) ? media.audio : null)?.stream ?? null,
    coverageUs: record.status==='completed' && durationUs!==null && name!=='probe'
      ? [0,Math.min(durationUs,record.durationUs ?? durationUs)] : null,
    ...(name==='timestamps' ? {displayedFrames:pts.length} : {}),
    ...(name==='whisper' ? {language:record.language ?? null,warning:record.searchWarning ?? null,
      heardUs:record.heardUs ?? []} : {}),
  }]));
  const row = { id:asset.assetId, kind:asset.kind, fingerprint:asset.fingerprint, durationUs, media,
    analyses, events:[] };
  function add(analyzer,type,sourceUs,atUs,data) {
    if (sourceUs) {
      sourceUs = [Math.max(0,sourceUs[0]), Math.min(durationUs,sourceUs[1])];
      if (!interval(sourceUs,durationUs)) return;
    }
    if (atUs !== null && (atUs<0 || atUs>=durationUs)) return;
    const target = atUs ?? (sourceUs ? Math.floor((sourceUs[0]+sourceUs[1])/2) : null);
    let frame = target === null ? undefined : displayedAt(pts,target);
    if (type==='shot' && (frame===undefined || frame<sourceUs[0])) {
      frame = displayedAt(pts,sourceUs[1]-1);
      if (frame===undefined || frame<sourceUs[0]) return;
    }
    const e = { analyzer, key:analyses[analyzer].key, type, sourceUs, atUs,
      frameUs:frame===undefined?[]:[frame], data, inferences:[], corrections:[] };
    e.id = evidenceId(projectId,row,e);
    for (const note of notes.get(e.id) ?? []) {
      (note.origin === 'human' ? e.corrections : e.inferences).push(note);
    }
    row.events.push(e);
  }
  if (asset.kind==='image') add('photo','photo',null,null,media.photo);
  if (shots && pts.length) {
    for (const {sourceUs,...features} of shots.shots) add('shots','shot',sourceUs,null,features);
    for (const {atUs,...cut} of shots.cuts) add('shots','cut',null,atUs,cut);
    for (const t of shots.flatChangeCandidatesUs) add('shots','flatChange',null,t,{reviewRequired:true});
  }
  if (voice) {
    add('vad','audio',[0,voice.durationUs],null,{ speechLevelDb:voice.speechLevelDb });
    for (const span of voice.speechUs) add('vad','speech',span,null,{});
    for (const span of voice.pauseCandidatesUs) add('vad','pause',span,null,{reviewRequired:true});
  }
  if (transcript) {
    for (const {bounds,data} of utterances(transcript, voice?.speechUs ?? [], durationUs)) {
      add('whisper','dialogue',bounds,null,data);
    }
    for (const f of transcript.fillerCandidates) add('whisper','filler',f.sourceUs,null,{kind:f.kind,reviewRequired:true});
  }
  const beat = done('beats');
  for (const mark of beat?.beats ?? []) add('beats','beat',null,mark.atUs,{
    confidence:mark.confidence, tempo:beat.tempo, downbeatCandidate:mark.downbeat, reviewRequired:true,
  });
  row.events.sort((a,b)=>(a.atUs ?? a.sourceUs?.[0] ?? 0)-(b.atUs ?? b.sourceUs?.[0] ?? 0));
  return row;
}

export function searchIndex(index,{assetId,type,text='',rangeUs,includeInferences=false}={}) {
  if (assetId!==undefined && !index.assets.some(a=>a.id===assetId)) throw new Error('素材不在本次选择范围');
  if (rangeUs!==undefined && !interval(rangeUs,Number.MAX_SAFE_INTEGER)) throw new Error('查询区间无效');
  const clean = s=>s.normalize('NFKC').toLowerCase().replace(/[\p{P}\s]/gu,'');
  const query = clean(text);
  if (text && !query) throw new Error('搜索内容为空');
  const hits=[];
  for (const a of index.assets) {
    if (assetId!==undefined && assetId!==a.id) continue;
    for (const e of a.events) {
      if (type!==undefined && e.type!==type) continue;
      if (rangeUs && !(e.sourceUs ? e.sourceUs[0]<rangeUs[1] && e.sourceUs[1]>rangeUs[0]
        : e.atUs!==null && rangeUs[0]<=e.atUs && e.atUs<rangeUs[1])) continue;
      const matchedBy=[];
      if (query) {
        const matches=s=>s && clean(s).includes(query);
        if ([e.data.raw,e.data.searchText].some(matches)) matchedBy.push('transcript');
        if (e.corrections.some(n=>matches(n.text))) matchedBy.push('human');
        if (includeInferences===true && e.inferences.some(n=>matches(n.text))) matchedBy.push('model');
        if (!matchedBy.length) continue;
      }
      hits.push({ assetId:a.id, kind:a.kind, evidenceId:e.id, matchedBy, ...e });
    }
  }
  return hits;
}
