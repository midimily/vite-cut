import { compose } from '../craft/language.mjs';
import { quality,shotStats } from '../craft/visual.mjs';
import { designSound } from './sound.mjs';
import { isDeepStrictEqual as equal } from 'node:util';
import { actions } from '../narrative/action.mjs';
import { bestWindow,relationSummary,chapters,chapterNames,titles } from '../narrative/plan.mjs';
import { cues,meaning,report } from '../narrative/meaning.mjs';
import { runLocal } from '../narrative/competition.mjs';
import { relations } from '../agent/events.mjs';
import { cropTrack,isLine } from '../agent/continuity.mjs';
import { audit } from '../review/composition.mjs';
import { decisionKey,preference } from '../review/memory.mjs';
import { checkPlan,requireThat } from '../agent/policy.mjs';
import { castRoutes,paceRoutes } from './search.mjs';

const overlaps=([a,b],[x,y])=>a<y && x<b;
const yes=Number;
function prepare(c,id,{run,profile,craft}) {
  const j=run.plan.decisions.findIndex(d=>d.evidenceId===c.evidenceId);
  const old=run.plan.decisions[j]??{assetId:c.assetId,evidenceId:c.evidenceId,keepSourceAudio:false};
  const f=run.presentation[j]??{assetId:c.assetId,keys:cropTrack(c),retainedWidth:c.framing.size[0],
    stage:c.stage==='outside'?'外景':'补充镜头'};
  const lock=j>=0 && (old.keepSourceAudio || run.plan.lockedRanges.some(l=>overlaps(old.timelineFrames,l)) ||
    profile.votes[decisionKey(old,f)]==='accept');
  const pinned=lock?old.timelineFrames:null;
  const base=audit(c,old.sourceUs??c.bounds,f.keys);
  const min=lock?pinned[1]-pinned[0]:c.minFrames;
  // The old caps were pacing hints for eight slots. Longer holds are allowed
  // only inside sampled footage, with the original subject and action checks.
  const max=lock?min:c.photo?126:c.stage==='kitchen'?150:216;
  const windows=new Map();
  const visual=craft?range=>14*(quality(shotStats(c,range))-.85):null;
  for(let n=min;n<=max;n++) {
    const w=lock?{sourceUs:old.sourceUs,m:base,info:relationSummary(c,old.sourceUs,f),score:base.score}:
      bestWindow(c,old,f,n,j>=0,profile,base,visual);
    if(!w || w.m.lost || (!lock && w.partial)) continue;
    if(!lock && !c.photo && (w.sourceUs[0]<c.anchor-6000000 || w.sourceUs[1]>c.anchor+6000000)) continue;
    windows.set(n,w);
  }
  const lo=windows.keys().next().value??0,hi=[...windows.keys()].at(-1)??0;
  const sample=windows.get(lo),hints=cues(c,old),line=isLine(c);
  const options=Array.from({length:hi-lo+1},(_,i)=>windows.get(lo+i)?.score??null);
  const token={id,lo,hi,options,lock:pinned,required:!!(lock || c.protect.length || line),
    quality:sample?.m.score??0,preference:sample?preference(sample.m,profile):0,
    affinity:profile.affinity[c.evidenceId]??0,stable:sample?.m.stability??.5,
    human:yes(hints.human),action:yes(c.analysis.events.some(e=>e.complete)),
    dialogue:yes(line),line,photo:yes(c.photo),warm:yes(hints.smile),
    place:yes(c.stage==='outside'),detail:yes(['kitchen','table'].includes(c.stage)),
    performance:yes(c.stage==='mic'),process:yes(c.events.length>0),
    result:yes(c.events.some(e=>e.phase>=2) || c.stage==='raise')};
  return {c,f,old,token,windows};
}

export async function routePool(context) {
  const {cards,run,index,taste}=context;
  requireThat(cards.length<=9 && cards.every(c=>Number.isSafeInteger(c.atMs)),'route_clock_required');
  requireThat(run.plan.timeline.durationFrames===900 && run.plan.timeline.fpsNum===30 &&
    run.plan.timeline.fpsDen===1 && context.signals && taste,'invalid_route_context');
  if(context.craft) requireThat(run.plan.timeline.width===1080 && run.plan.timeline.height===1920,'craft_canvas_required');
  const order=relations(cards,run.request.reviewRules?.before??[]);
  const pool=cards.filter(c=>Number.isSafeInteger(c.atMs)).sort((a,b)=>a.atMs-b.atMs)
    .map((c,i)=>prepare({...c,analysis:actions(c)},i,context));
  const conflicts=[];
  for(const [i,x] of pool.entries()) for(let j=i+1;j<pool.length;j++) {
    if(order.edges.some(e=>e.from===pool[j].c.assetId && e.to===x.c.assetId)) conflicts.push([i,j]);
  }
  const {timeline,bgm}=run.plan,total=timeline.durationFrames;
  const beats=index.assets.find(a=>a.id===bgm.assetId).events.filter(e=>e.type==='beat')
    .map(e=>Math.round((e.atUs-bgm.sourceUs[0])*30/1e6)).filter(f=>f>0 && f<total);
  const tokens=pool.map(r=>r.token);
  const routes=await runLocal({cards:tokens.map(({options,...t})=>t),conflicts,total},castRoutes);
  const paths=[];
  for(const route of routes) {
    const options=route.options.filter(o=>{
      try {order.verify(o.ids.map(i=>pool[i].c));return true;} catch {return false;}
    }).slice(0,4);
    const requests=options.flatMap(o=>[false,true].map(revision=>({...o,revision})));
    const solutions=await runLocal({cards:tokens,requests,beats,total,weights:taste.weights},paceRoutes);
    const seen=new Set();
    for(const [i,path] of solutions.entries()) {
      if(!path) continue;
      const key=JSON.stringify([path.ids,path.ends]);
      if(seen.has(key)) continue;
      seen.add(key);
      paths.push({...path,merit:requests[i].merit,feasible:route.feasible});
    }
    requireThat(seen.size,'no_route_'+route.id);
  }
  return {pool,order,paths,beats};
}

const labels={outside:'外景',mic:'持麦',seat:'席间',call:'招呼',table:'餐桌',kitchen:'备餐',raise:'举杯',dialogue:'对白'};
function materialize(path,search,context) {
  const {order,pool,beats}=search;
  const {run,profile,index,taste,signals}=context;
  const rows=path.ids.map(i=>pool[i]);
  const selected=rows.map(x=>x.c);
  const edges=order.verify(selected);
  const arc=chapters(selected);
  const picks=rows.map(({c,f,old,token,windows},i)=>{
    const a=path.ends[i-1]??0,b=path.ends[i];
    const w=windows.get(b-a);
    requireThat(w && !w.m.lost,'unsafe_route_window');
    if(token.lock) requireThat(equal(token.lock,[a,b]),'route_moved_lock');
    const ref=token.lock?old:{assetId:c.assetId,evidenceId:c.evidenceId,timelineFrames:[a,b],
      keepSourceAudio:false,sourceUs:w.sourceUs,
      reason:titles[path.id]+' · '+chapterNames[arc[i]]+' · '+(labels[c.stage]??f.stage)+
        (w.full?'，保留动作起势和回落。':'，遵循事件与拍摄顺序。')};
    const pick={ref,c,f,info:w.info,metrics:w.m};
    pick.meaning=meaning(pick,signals,beats);
    return pick;
  });
  const plan={...run.plan,baseRevision:0,decisions:picks.map(p=>p.ref)};
  checkPlan(plan,index,{...run.request,baseRevision:0,previousPlan:run.plan,acceptance:undefined});
  const presentation=picks.map(({f,c,metrics})=>({...f,elapsed:Math.round((c.atMs-selected[0].atMs)/1000),
    reviewEdges:metrics.warnings.length>0}));
  for(const {token,c} of pool) if(token.required) requireThat(selected.includes(c),'missing_required_card');
  const shots=picks.map(({c,info,metrics},i)=>({chapter:arc[i],stage:c.stage,assetId:c.assetId,
    fixed:!!rows[i].token.lock,...info,risks:metrics.warnings,
    connected:i>0 && selected[i-1].episode===c.episode && c.atMs-selected[i-1].atMs<=300000}));
  const sound=designSound(plan,index,shots.map(s=>s.stage),path.id);
  const semantics=report(picks,arc);
  const chapterFrames=[0,0,0,0];
  path.ends.forEach((end,i)=>chapterFrames[arc[i]]+=end-(path.ends[i-1]??0));
  const old=run.plan.decisions.map(d=>d.assetId),ids=selected.map(c=>c.assetId);
  const route={revision:path.revision,sound,added:ids.filter(id=>!old.includes(id)),removed:old.filter(id=>!ids.includes(id)),
    quality:Math.round(picks.reduce((s,p)=>s+p.metrics.score,0)/shots.length),
    merit:Math.round(path.merit*100)/100,feasible:path.feasible};
  const narrative={id:path.id,shots,ends:path.ends,chapterFrames,edges,semantics,route,
    onBeat:path.ends.filter(b=>beats.includes(b)).length,
    full:shots.flatMap(s=>s.events).filter(e=>e.state==='complete').length,
    pairs:shots.filter(s=>s.visibleTogether).length,alternatives:search.paths.length,
    memoryVersion:profile.version,tasteVersion:taste.version};
  if(context.craft) narrative.craft=compose(picks,narrative,context.styleMemory);
  return {plan,narrative,presentation};
}

export async function planDirections(context) {
  const search=await routePool(context);
  return search.paths.map(p=>materialize(p,search,context));
}

export async function gradedDirections(context) {
  const {grade}=await import('./critic.mjs');
  const results=await planDirections(context);
  const grades=await grade(results.map(r=>r.narrative));
  for(const [i,r] of results.entries()) {
    r.narrative.score=grades[i].score;
    r.narrative.route.preview=grades[i];
  }
  return results;
}
