import { requireThat } from '../agent/guard.mjs';
import { commit } from '../agent/models.mjs';
import { readFileSync } from 'node:fs';

// This trusted function is executed in Pi's QuickJS runtime. It receives
// numbered options and numerical evidence, not files, programs or prompts.
export function compete({slots,beats,total,semantic}) {
  const styles=[
    {id:'gesture',focus:'action',targets:[.18,.34,.29,.19],beatWeight:1.5},
    {id:'voice',focus:'voice',targets:[.13,.39,.28,.20],beatWeight:2.5},
    {id:'rhythm',focus:'beat',targets:[.17,.35,.27,.21],beatWeight:5},
  ];
  if(semantic) styles.push({id:'arc',focus:'arc',targets:[.14,.38,.23,.25],beatWeight:1.25});
  const cuts=new Set(beats);
  const variants=[];
  const desired=[.29,.4,.63,.32];
  const clip=x=>Math.max(-1,Math.min(1,x));
  const rank=(o,previous,i)=>{
    const {level,focus,response,links}=o.story;
    const chapter=slots[i].chapter;
    const shape=1-Math.min(1,Math.abs(level-desired[chapter])*2);
    const pace=(o.b-o.a)/total;
    const variation=previous?Math.abs(pace-(previous.b-previous.a)/total)/2:0;
    const delta=previous?level-previous.story.level:0;
    const turn=previous && slots[i-1].chapter!==chapter;
    const transition=turn?clip((chapter===3?-delta:delta)*3):0;
    const link=previous?links[previous.id]:0;
    const features=o.story.vector.slice();
    features[5]=variation;
    const custom=features.reduce((s,x,k)=>s+semantic.weights[k]*x/semantic.scales[k],0);
    return {shape,transition,link,focus,response,features,custom};
  };
  for(const style of styles) {
    // Generate paths over feasible transitions. Every slot is a contiguous
    // range. The host has already removed any option that violates a lock.
    let paths=new Map([[0,[{value:0,ids:[],ends:[]}]]]);
    for(const [i,slot] of slots.entries()) {
      const next=new Map();
      for(const o of slot.options) {
        const previous=paths.get(o.a);
        if(!previous) continue;
        const length=o.b-o.a;
        let want=style.targets[slot.chapter]*total/slots.filter(s=>s.chapter===slot.chapter).length;
        if(style.focus==='action' && o.full) want+=42;
        if(style.focus==='voice' && slot.portrait) want+=23;
        if(style.focus==='voice' && slot.beforeLine) want+=12;
        if(style.focus==='beat' && i%2===0) want-=13;
        if(style.focus==='arc') {
          // Let an action land before the next cut. Accelerate on the way
          // into the climax, then let the last image outlast its neighbour.
          if(o.full) want+=26;
          if(slot.beforeLine) want-=24;
          if(slot.chapter===2 && !o.story.response) want-=12;
          if(slot.chapter===3) want+=i===slots.length-1?22:-10;
        }
        const tempo=-Math.pow((length-want)/23,2);
        const change=variants.some(v=>v.ids[i]===o.id)?-1.5:0;
        const base=tempo+o.quality/20+o.preference+change+
          (cuts.has(o.b)?style.beatWeight:0)+(style.focus==='action'?2.5:1)*o.full+
          (style.focus==='voice'?1:.3)*o.pair+(style.focus==='beat'?o.stable:0)+
          (style.focus==='voice' && o.alternate?2:0);
        // Keep a path per last option when the score depends on the
        // outgoing actor, action or pace. An end time alone is insufficient.
        let best;
        for(const prior of previous) {
          let value=prior.value+base;
          if(semantic) {
            const r=rank(o,prior.last,i);
            value+=3*r.shape+1.4*r.transition+1.8*r.link+1.2*r.response+
              (style.focus==='voice'?1.6:.45)*r.focus+.45*r.custom;
            if(style.focus==='arc') value+=5*r.shape+4*r.transition+2*r.link+
              (slot.chapter===2?8:-4)*o.story.level;
          }
          if(!best || best.value<value) best={value,last:o,
            ids:[...prior.ids,o.id],ends:[...prior.ends,o.b]};
        }
        if(!next.has(o.b)) next.set(o.b,[best]);
        else if(semantic) next.get(o.b).push(best);
        else if(next.get(o.b)[0].value<best.value) next.set(o.b,[best]);
      }
      paths=next;
    }
    const path=paths.get(total)?.sort((a,b)=>b.value-a.value)[0];
    if(!path || variants.some(v=>v.ids.every((id,i)=>id===path.ids[i]))) continue;
    // A common rubric, independent of the generation objective.
    const chosen=path.ids.map((id,i)=>slots[i].options.find(o=>o.id===id));
    const avg=fn=>chosen.reduce((sum,o)=>sum+fn(o),0)/chosen.length;
    const onBeat=chosen.slice(0,-1).filter(o=>cuts.has(o.b)).length;
    const chapterFrames=[0,0,0,0];
    chosen.forEach((o,i)=>{chapterFrames[slots[i].chapter]+=o.b-o.a;});
    const arc=1-chapterFrames.reduce((sum,f,i)=>sum+Math.abs(f/total-[.17,.35,.27,.21][i]),0)/2;
    const full=chosen.reduce((s,x)=>s+x.full,0),pairs=chosen.reduce((s,x)=>s+x.pair,0);
    const score=avg(o=>o.quality)*.35+avg(o=>o.stable)*10+arc*20+
      onBeat/(chosen.length-1)*13+Math.min(1,full)*12+Math.min(1,pairs)*10+avg(o=>o.preference);
    const result={id:style.id,ids:path.ids,ends:path.ends,chapterFrames,onBeat,full,pairs,score:Math.round(score*100)/100};
    if(semantic) {
      const terms=chosen.map((o,i)=>rank(o,chosen[i-1],i));
      const sum=fn=>terms.reduce((n,r)=>n+fn(r),0);
      const levels=chapterFrames.map((frames,k)=>Math.round(100*chosen.reduce((s,o,i)=>
        s+(slots[i].chapter===k?(o.b-o.a)*o.story.level:0),0)/frames)/100);
      const margin=levels[2]-(levels[0]+levels[1]+levels[3])/3;
      const shape=sum(r=>r.shape)/terms.length;
      const dynamic=clip(margin*3+sum(r=>r.transition)/6);
      const context=Math.min(1,sum(r=>r.link+r.response));
      result.vector=semantic.weights.map((_,k)=>sum(r=>r.features[k]));
      result.vector[7]=(1+margin)/2;
      result.baseScore=Math.round((score*.78+shape*9+dynamic*5+context*5+sum(r=>r.focus)/terms.length*3)*100)/100;
    }
    variants.push(result);
  }
  if(semantic) for(const v of variants) {
    // Bound the overall preference effect. Features common to all cuts
    // contribute zero, even for a long history of selections.
    const delta=v.vector.reduce((s,x,k)=>{
      const mean=variants.reduce((t,r)=>t+r.vector[k],0)/variants.length;
      return s+semantic.weights[k]*clip((x-mean)/semantic.scales[k]);
    },0);
    v.tasteBonus=Math.round(300*clip(delta/2.5))/100;
    v.score=Math.round((v.baseScore+v.tasteBonus)*100)/100;
  }
  for(const v of variants) delete v.vector;
  return variants.sort((a,b)=>b.score-a.score || a.id.localeCompare(b.id));
}

export async function piCompetition(input) {
  return runLocal(input,compete);
}

// The functions passed here are host modules, never model output or user text.
export async function runLocal(input,algorithm) {
  requireThat(readFileSync(new URL('../../.local/pi/.vite-cut-commit',import.meta.url),'utf8').trim()===commit,'pi_snapshot_mismatch');
  const { InlineCodemodeSandbox,loadQuickJSWasm }=await import('../../.local/pi/packages/codemode/dist/index.js');
  const sandbox=new InlineCodemodeSandbox({wasm:await loadQuickJSWasm(),timeoutMs:5000,
    memoryLimitBytes:24*1024*1024,interruptBudget:250000,
    tools:[{name:'board',execute:async()=>input}]});
  try {
    const out=await sandbox.execute('return ('+algorithm.toString()+')(await tools.board({}));');
    requireThat(out.ok && Array.isArray(out.value),'competition_failed');
    return out.value;
  } finally {await sandbox.close();}
}
