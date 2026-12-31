import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { hash } from '../media-index/contract.mjs';
import { requireThat } from '../agent/guard.mjs';

export const aspects={composition:'主体布局',light:'明暗',palette:'色彩浓度',scale:'景别变化',continuity:'视觉平顺度',close:'近景比重'};
const changes={composition:.06,light:.05,palette:.05,scale:.2,continuity:.09,close:.12};
const clamp=x=>Math.max(-1,Math.min(1,x));
const round=x=>Math.round(x*10000)/10000;

// Compare measured edits, never a route name or the director's own score.
// A neutral rating carries no directional evidence.
export function delta(rows,style,stars,keys) {
  const chosen=rows.find(r=>r.style===style);
  requireThat(chosen && rows.length>=2 && rows.every(r=>r.features) &&
    new Set(rows.map(r=>r.key)).size===rows.length,'invalid_rating_set');
  requireThat(/^[1-5]$/.test(String(stars)) && keys.length && keys.every(k=>Object.hasOwn(aspects,k)) &&
    new Set(keys).size===keys.length,'invalid_rating');
  const out={};
  for(const k of keys.toSorted()) {
    const value=chosen.features[k],others=rows.filter(r=>r!==chosen).map(r=>r.features[k]);
    requireThat([value,...others].every(x=>Number.isFinite(x) && x>=0 && x<=1),'insufficient_rating_evidence');
    const diff=(value-others.reduce((a,b)=>a+b,0)/others.length)/changes[k];
    out[k]=Number(stars)===3 || Math.abs(diff)<.1?0:round(clamp(diff)*(Number(stars)-3)/2);
  }
  return out;
}

export function ratings(project) {
  const db=new DatabaseSync(join(project,'.vite-cut-index/index.sqlite'));
  db.exec(`PRAGMA busy_timeout=5000;
    CREATE TABLE IF NOT EXISTS craft_ratings(
      scope TEXT NOT NULL, edit TEXT NOT NULL, stars INTEGER NOT NULL, delta TEXT NOT NULL,
      PRIMARY KEY(scope,edit)
    )`);
  const scope=ids=>hash(ids.toSorted());
  function read(ids) {
    const rows=db.prepare('SELECT edit,stars,delta FROM craft_ratings WHERE scope=? ORDER BY edit').all(scope(ids));
    const weights={},support={};
    const votes=rows.map(r=>JSON.parse(r.delta));
    for(const k of Object.keys(aspects)) {
      const values=votes.map(r=>r[k]).filter(Boolean);
      const sum=values.reduce((s,x)=>s+x,0);
      const agree=values.filter(x=>x*sum>0).length;
      support[k]=values.length;
      weights[k]=agree>=2 && agree/values.length>=.67?round(sum/(values.length+2)):0;
    }
    return {version:hash(rows),count:rows.length,weights,support};
  }
  function record(ids,rows,style,stars,keys) {
    const edit=rows.find(r=>r.style===style)?.key;
    requireThat(edit,'invalid_choice');
    if(stars==='clear') return db.prepare('DELETE FROM craft_ratings WHERE scope=? AND edit=?').run(scope(ids),edit).changes;
    const votes=delta(rows,style,stars,keys);
    return db.prepare(`INSERT INTO craft_ratings VALUES(?,?,?,?)
      ON CONFLICT(scope,edit) DO UPDATE SET stars=excluded.stars,delta=excluded.delta
      WHERE craft_ratings.stars<>excluded.stars OR craft_ratings.delta<>excluded.delta`)
      .run(scope(ids),edit,Number(stars),JSON.stringify(votes)).changes;
  }
  return {read,record,close:()=>db.close()};
}
export function styleMemory(project,ids) {
  const db=ratings(project);
  try {return db.read(ids);} finally {db.close();}
}
export function bonus(features,memory) {
  let sum=0;
  for(const [k,w] of Object.entries(memory.weights)) if(w && features[k]!==null) sum+=w*(features[k]-.5);
  return round(3*clamp(sum*2));
}
