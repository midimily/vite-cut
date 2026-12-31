import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { hash } from '../media-index/contract.mjs';
import { requireThat } from '../agent/guard.mjs';

export const decisionKey=(clip,framing)=>hash([clip.evidenceId,clip.sourceUs,clip.timelineFrames[1]-clip.timelineFrames[0],
  clip.keepSourceAudio,framing.retainedWidth,framing.keys.map(k=>[k.atUs,k.x])]);
const features=['visibility','motion','detail','stability'];

// Only deliberate, reversible decisions. The row contains neither paths nor
// transcripts, positions, names or tracking IDs. Repeated votes replace.
export function memory(project) {
  const db=new DatabaseSync(join(project,'.vite-cut-index/index.sqlite'));
  db.exec(`PRAGMA busy_timeout=5000;
    CREATE TABLE IF NOT EXISTS director_feedback(
      decision TEXT PRIMARY KEY, evidence TEXT NOT NULL, choice TEXT NOT NULL,
      metrics TEXT NOT NULL, updated INTEGER NOT NULL
    )`);
  return {
    record({key,evidence,metrics},choice) {
      requireThat(/^[0-9a-f]{64}$/.test(key) && /^ev_[0-9a-f]{64}$/.test(evidence) &&
        ['accept','reject','clear'].includes(choice),'invalid_feedback');
      if(choice==='clear') return db.prepare('DELETE FROM director_feedback WHERE decision=?').run(key).changes;
      const compact={};
      for(const f of features) {
        const v=metrics[f];
        requireThat(v===null || (Number.isFinite(v) && v>=0 && v<=1),'invalid_feature');
        compact[f]=v;
      }
      return db.prepare(`INSERT INTO director_feedback VALUES (?,?,?,?,?)
        ON CONFLICT(decision) DO UPDATE SET choice=excluded.choice, metrics=excluded.metrics, updated=excluded.updated
        WHERE director_feedback.choice<>excluded.choice`).run(key,evidence,choice,JSON.stringify(compact),Date.now()).changes;
    },
    profile(allowedIds) {
      const allowed=new Set(allowedIds);
      const rows=db.prepare('SELECT * FROM director_feedback ORDER BY decision').all().filter(r=>allowed.has(r.evidence));
      const votes=Object.fromEntries(rows.map(r=>[r.decision,r.choice]));
      const affinity={};
      for(const id of allowed) {
        const related=rows.filter(r=>r.evidence===id);
        if(!related.length) continue;
        const net=related.reduce((n,r)=>n+(r.choice==='accept'?1:-1),0);
        // Small tie-break for future Pi storyboards. Exact decisions remain
        // protected separately, and a mandatory scene cannot be voted out.
        affinity[id]=net/(related.length+2)*.4;
      }
      const weights={};
      // Use a bounded contrast only when both outcomes have repeated support.
      // A single strong opinion protects that edit without teaching a style.
      for (const f of features) {
        const group=vote=>rows.filter(r=>r.choice===vote).map(r=>JSON.parse(r.metrics)[f]).filter(Number.isFinite);
        const yes=group('accept'),no=group('reject');
        const avg=a=>a.reduce((sum,v)=>sum+v,0)/a.length;
        weights[f]=Math.min(yes.length,no.length)<2?0:Math.max(-2,Math.min(2,(avg(yes)-avg(no))*4));
      }
      return {votes,weights,affinity,version:hash([votes,weights]),count:rows.length};
    },
    close:()=>db.close(),
  };
}
export const preference=(m,profile)=>features.reduce((n,f)=>n+((m[f]??0.5)-0.5)*(profile.weights[f]??0),0);
