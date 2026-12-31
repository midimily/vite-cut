import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { hash } from '../media-index/contract.mjs';
import { requireThat } from '../agent/guard.mjs';

// Normalised edit properties, independent of style labels or the order
// presented on the page. The first six can be recovered from old batches.
export const dimensions=['photo','action','beforeVoice','beat','ending','variation','lead','contrast'];
export const scales=[.08,.04,.04,.25,.06,.15,.08,.12];
const unit=n=>Math.min(1,Math.max(-1,n));
const round=n=>Math.round(n*10000)/10000;
export const zeros=()=>dimensions.map(()=>0);

export function describe({plan,narrative:n}) {
  const cuts=plan.decisions,total=plan.timeline.durationFrames;
  const v=zeros(),durations=cuts.map(c=>c.timelineFrames[1]-c.timelineFrames[0]);
  cuts.forEach((c,i)=>{
    const share=durations[i]/total;
    if(c.sourceUs===null) v[0]+=share;
    if(n.shots[i].events.some(e=>e.state==='complete')) v[1]+=share;
    if(cuts[i+1]?.keepSourceAudio) v[2]+=share;
    if(n.shots[i].chapter===3) v[4]+=share;
    if(i) v[5]+=Math.abs(durations[i]-durations[i-1])/total/2;
    if(n.semantics?.shots[i].focus==='lead') v[6]+=share;
  });
  v[3]=n.onBeat/(cuts.length-1);
  if(n.semantics) {
    const [a,b,c,d]=n.semantics.chapters.map(x=>x.level/100);
    v[7]=(1+c-(a+b+d)/3)/2;
  }
  return v.map(round);
}

export function contrast(rows,choice) {
  const chosen=rows.find(r=>r.style===choice);
  requireThat(chosen && rows.length>=2 && new Set(rows.map(r=>r.style)).size===rows.length,'invalid_choice');
  const rest=rows.filter(r=>r!==chosen);
  return chosen.vector.map((x,i)=>{
    const mean=rest.reduce((s,r)=>s+r.vector[i],0)/rest.length;
    return round(unit((x-mean)/scales[i]));
  });
}

// One reversible vote per set of edits. Permuting the list, re-exporting
// or choosing again cannot manufacture independent support.
export function preferences(project) {
  const db=new DatabaseSync(join(project,'.vite-cut-index/index.sqlite'));
  db.exec(`PRAGMA busy_timeout=5000;
    CREATE TABLE IF NOT EXISTS narrative_choices(
      scope TEXT NOT NULL, edits TEXT NOT NULL, picked TEXT NOT NULL, delta TEXT NOT NULL,
      PRIMARY KEY(scope,edits)
    )`);
  const scope=ids=>hash(ids.toSorted());
  function read(ids) {
    const rows=db.prepare('SELECT edits,picked,delta FROM narrative_choices WHERE scope=? ORDER BY edits').all(scope(ids));
    const sums=zeros();
    for(const r of rows) JSON.parse(r.delta).forEach((x,i)=>{sums[i]+=x;});
    const weights=sums.map(x=>round(x/(rows.length+1)));
    return {version:hash(rows),count:rows.length,weights};
  }
  function record(ids,rows,style) {
    const key=scope(ids),edits=hash(rows.map(r=>r.key).sort());
    requireThat(rows.length>=2 && new Set(rows.map(r=>r.key)).size===rows.length &&
      rows.every(r=>r.vector.length===dimensions.length && r.vector.every(x=>Number.isFinite(x) && x>=0 && x<=1)),
      'invalid_edit_set');
    if(style==='clear') return db.prepare('DELETE FROM narrative_choices WHERE scope=? AND edits=?').run(key,edits).changes;
    const delta=contrast(rows,style);
    const picked=rows.find(r=>r.style===style).key;
    return db.prepare(`INSERT INTO narrative_choices VALUES(?,?,?,?)
      ON CONFLICT(scope,edits) DO UPDATE SET picked=excluded.picked,delta=excluded.delta
      WHERE narrative_choices.picked<>excluded.picked`).run(key,edits,picked,JSON.stringify(delta)).changes;
  }
  return {record,read,close:()=>db.close()};
}
export function taste(project,ids) {
  const db=preferences(project);
  try {return db.read(ids);} finally {db.close();}
}
