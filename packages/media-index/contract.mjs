import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';

export const version = 'source-index-2.0';
export const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
export const validId = id => typeof id === 'string' && /^[A-Za-z0-9_-]{1,100}$/.test(id);
const sha = value => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
const time = n => Number.isSafeInteger(n) && n >= 0;
export const interval = (v, limit) => Array.isArray(v) && v.length === 2 && v.every(time)
  && v[0] < v[1] && v[1] <= limit;

export function evidenceId(project, asset, event) {
  // User corrections do not change the underlying observation or its identity.
  // Swift dictionaries can serialize in a different order on every invocation.
  const canonical = (_,value) => value && typeof value === 'object' && !Array.isArray(value)
    ? Object.fromEntries(Object.keys(value).sort().map(k=>[k,value[k]])) : value;
  return 'ev_' + hash([project, asset.id, asset.fingerprint, event.analyzer, event.key,
    event.type, event.sourceUs, event.atUs, event.frameUs, JSON.stringify(event.data,canonical)]);
}

const types = {
  photo: 'photo', audio: 'vad', shot: 'shots', cut: 'shots', flatChange: 'shots',
  speech: 'vad', pause: 'vad', dialogue: 'whisper', filler: 'whisper', beat: 'beats',
};

export function validateIndexV2(index) {
  assert.ok(index?.schemaVersion === 2 && index.analysisVersion === version && validId(index.projectId),
    '素材索引版本或工程无效');
  assert.deepEqual(index.timeBase,[1,1_000_000]);
  assert.ok(Array.isArray(index.assets) && index.assets.length, '未选择素材');
  const ids = new Set(), refs = new Set();
  for (const a of index.assets) {
    assert.ok(validId(a.id) && !ids.has(a.id) && sha(a.fingerprint), '素材 ID 重复或内容摘要无效');
    ids.add(a.id);
    const still = a.kind === 'image';
    assert.ok(['audio','video','image'].includes(a.kind) &&
      (still ? a.durationUs === null : time(a.durationUs) && a.durationUs > 0), '素材类型或时长无效');
    if (still) {
      const p = a.media.photo;
      assert.ok(p && [p.pixelWidth,p.pixelHeight,p.width,p.height].every(x=>time(x) && x>0) &&
        Number.isInteger(p.orientation) && p.orientation>=1 && p.orientation<=8, '图片元数据不完整');
      assert.deepEqual([p.width,p.height],p.orientation>=5?[p.pixelHeight,p.pixelWidth]:[p.pixelWidth,p.pixelHeight]);
    } else {
      assert.ok(time(a.media[a.kind]?.stream),'缺少源流');
    }
    assert.equal(a.analyses[still?'photo':'probe']?.status,'completed','缺少素材探测结果');
    for (const [name,entry] of Object.entries(a.analyses)) {
      const expected = ['shots','timestamps'].includes(name) ? a.media.video?.stream :
        ['vad','beats','whisper'].includes(name) ? a.media.audio?.stream : null;
      assert.ok(expected!==undefined && expected===entry.stream && sha(entry.key),'分析源流或摘要无效');
      if (entry.coverageUs!==null) assert.ok(entry.status==='completed' && interval(entry.coverageUs,a.durationUs),
        '分析区间无效');
    }
    assert.ok(Array.isArray(a.events) && (!still || a.events.length===1),'素材事件无效');
    for (const e of a.events) {
      assert.ok(Object.hasOwn(types,e.type) && types[e.type] === e.analyzer && sha(e.key)
        && a.analyses[e.analyzer]?.key === e.key && a.analyses[e.analyzer].status === 'completed',
        '分析来源无效');
      assert.ok(!refs.has(e.id) && e.id === evidenceId(index.projectId,a,e),'证据 ID 不符或重复');
      refs.add(e.id);
      assert.equal(e.type==='photo',still);
      if (['cut','flatChange','shot'].includes(e.type)) assert.equal(a.kind,'video');
      if (['vad','beats','whisper'].includes(e.analyzer)) assert.ok(a.media.audio,'音频证据缺少音轨');
      if (still) assert.ok(e.sourceUs===null && e.atUs===null,'照片没有源时长');
      else if (['cut','beat','flatChange'].includes(e.type)) {
        assert.ok(e.sourceUs===null && time(e.atUs) && e.atUs<a.durationUs,'点事件越界');
      } else assert.ok(e.atUs===null && interval(e.sourceUs,a.durationUs),'源区间越界');
      assert.ok(Array.isArray(e.frameUs) && e.frameUs.every((t,i)=>a.kind==='video' && time(t)
        && t<a.durationUs && (!i || t>e.frameUs[i-1])), '证据帧无效');
      if (e.type==='shot') assert.ok(e.frameUs.length>0 &&
        e.frameUs.every(t=>e.sourceUs[0]<=t && t<e.sourceUs[1]), '镜头缺少区间内证据帧');
      for (const [values,origin] of [[e.inferences,'model'],[e.corrections,'human']]) {
        assert.ok(Array.isArray(values) && values.every(n=>n?.origin===origin &&
          [n.source,n.text].every(s=>typeof s==='string' && s.trim() && s.length<=8192)), '证据注释无效');
      }
    }
  }
  return index;
}
