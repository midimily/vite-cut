import { isDeepStrictEqual as equal } from 'node:util';
import { actions,coverage } from './action.mjs';
import { piCompetition } from './competition.mjs';
import { meaning,relation,report } from './meaning.mjs';
import { scales } from './taste.mjs';
import { decisionKey,preference } from '../review/memory.mjs';
import { audit,position } from '../review/composition.mjs';
import { relations } from '../agent/events.mjs';
import { cropTrack,isLine } from '../agent/continuity.mjs';
import { checkPlan,requireThat } from '../agent/policy.mjs';

export const chapterNames=['铺垫','发展','高潮','收尾'];
export const titles={gesture:'动作先行',voice:'人物与对白',rhythm:'节拍推进',arc:'情绪起伏',
  portrait:'人物纪实',atmosphere:'氛围短片',event:'事件故事'};
const within=(t,range)=>t>=range[0] && t<range[1];
const overlap=([a,b],[c,d])=>a<d && b>c;

// Choose a turning point using actual signals. Reserve material on both
// sides so the climax and the closing image cannot collapse into one beat.
export function chapters(cards) {
  requireThat(cards.length>=4,'need_four_story_beats');
  const evidence=cards.map((c,i)=>{
    const gesture=c.analysis.events.some(e=>e.complete && e.kind==='approach');
    const arrival=c.events.some(f=>f.phase>=2);
    return {i,score:(isLine(c)?6:0)+(gesture?4:0)+(arrival?3:0)+
      (c.analysis.pairs.length?1:0)-Math.abs((i+.5)/cards.length-.65)};
  });
  const peak=evidence.slice(2,-1).sort((a,b)=>b.score-a.score)[0].i;
  const opening=Math.min(peak-1,cards[0].stage==='outside'?1:Math.max(1,Math.round(.2*cards.length)));
  const close=Math.min(cards.length-1,peak+1+(cards[peak+1].analysis.pairs.length?1:0));
  return cards.map((_,i)=>i<opening?0:i<peak?1:i<close?2:3);
}

export function relationSummary(card,range,layout) {
  const {events,pairs,tracks}=card.analysis;
  if(!range) return {events:[],together:0,visibleTogether:0,actors:[],pairs:[]};
  const included=events.map(e=>({kind:e.kind,actors:e.actors,startUs:e.startUs,peakUs:e.peakUs,
    endUs:e.endUs,state:coverage(e,range,layout)})).filter(e=>e.state!=='outside');
  const actors=[],samples=new Map();
  const inside=p=>Math.abs(p.centre.x-position(layout.keys,p.atUs))<=layout.retainedWidth/2;
  for(const t of tracks) {
    const seen=t.samples.filter(p=>within(p.atUs,range));
    if(seen.length<4) continue;
    actors.push({id:t.id,span:[seen[0].atUs,seen.at(-1).atUs],visible:seen.filter(inside).length,
      samples:seen.length,concatSupport:seen.filter(p=>p.concat!==null).length});
    samples.set(t.id,new Map(seen.map(p=>[p.atUs,p])));
  }
  const shared=[];
  for(const pair of pairs) {
    const [one,two]=pair.actors.map(id=>samples.get(id));
    if(!one || !two) continue;
    const both=[...one.values()].filter(p=>two.has(p.atUs));
    if(both.length<5) continue;
    const visible=both.filter(p=>inside(p) && inside(two.get(p.atUs))).length;
    shared.push({actors:pair.actors,samples:both.length,visible,span:[both[0].atUs,both.at(-1).atUs]});
  }
  return {events:included,actors,pairs:shared,together:shared.length,visibleTogether:shared.filter(p=>p.visible>=5).length};
}

function rangeOptions(c,old,n,original,visual) {
  if(c.photo) return [null];
  const span=Math.round(n*1e6/30);
  const lo=Math.max(c.bounds[0],c.anchor-span+200000),hi=Math.min(c.bounds[1]-span,c.anchor-200000);
  const starts=new Set();
  if(original) starts.add(old.sourceUs[0]);
  for(const e of c.analysis.events.filter(e=>e.complete)) {
    starts.add(Math.round((e.startUs+e.endUs-span)/2));
    starts.add(e.startUs-300000);
    starts.add(e.endUs+300000-span);
  }
  starts.add(c.anchor-Math.round(span/2));
  if(visual) for(const offset of [-800000,-400000,400000,800000]) starts.add(c.anchor-Math.round(span/2)+offset);
  return [...starts].filter(t=>t>=lo && t<=hi).map(t=>[t,t+span]);
}

export function bestWindow(c,old,f,n,original,profile,baseline,visual) {
  const originalRange=original && old.timelineFrames[1]-old.timelineFrames[0]===n;
  const windows=rangeOptions(c,old,n,original,visual);
  if(originalRange && !windows.some(r=>equal(r,old.sourceUs))) windows.push(old.sourceUs);
  const important=c.analysis.events.filter(e=>e.complete && e.startUs<=c.anchor && e.endUs>=c.anchor);
  let best;
  for(const sourceUs of windows) {
    if(important.some(e=>coverage(e,sourceUs,f)!=='complete')) continue;
    const choice={...old,assetId:c.assetId,evidenceId:c.evidenceId,sourceUs,timelineFrames:[0,n]};
    if(profile.votes[decisionKey(choice,f)]==='reject') continue;
    const m=audit(c,sourceUs,f.keys,original?baseline.focus:undefined);
    if(m.lost || (original && baseline.visibility!==null && (m.visibility===null ||
      m.visibility<baseline.visibility-.01 || m.personSamples<.7*baseline.personSamples))) continue;
    const info=relationSummary(c,sourceUs,f);
    const full=info.events.filter(e=>e.state==='complete').length;
    const partial=info.events.filter(e=>['partial','cropped'].includes(e.state)).length;
    if(visual && partial) continue;
    const score=(visual?visual(sourceUs):0)+m.score+full*10-partial*12+preference(m,profile)+(original && equal(sourceUs,old.sourceUs)?1:0);
    if(!best || best.score<score) best={sourceUs,m,info,score,full,partial};
  }
  return best;
}

function prepare({cards,run,index,profile,signals,taste}) {
  const {plan,presentation}=run,links=run.request.reviewRules?.before??[];
  const order=relations(cards,links);
  const pool=cards.map(c=>({...c,analysis:actions(c)}));
  const chosen=plan.decisions.map(d=>pool.find(c=>c.evidenceId===d.evidenceId));
  const arc=chapters(chosen);
  order.verify(chosen);
  const total=plan.timeline.durationFrames;
  const beats=index.assets.find(a=>a.id===plan.bgm.assetId).events.filter(e=>e.type==='beat')
    .map(e=>Math.round((e.atUs-plan.bgm.sourceUs[0])*30/1e6)).filter(f=>f>0 && f<total);
  const fixed=plan.decisions.map((c,i)=>c.keepSourceAudio || plan.lockedRanges.some(l=>overlap(c.timelineFrames,l)) ||
    profile.votes[decisionKey(c,presentation[i])]==='accept');
  const cuts=[[0],...plan.decisions.map((clip,i)=>{
    const end=clip.timelineFrames[1];
    if(fixed[i] || fixed[i+1] || end===total) return [end];
    return [...new Set([end,...beats.filter(f=>Math.abs(f-end)<=39),...[-36,-24,-12,12,24,36].map(d=>end+d)])];
  })];
  const choices=[],slots=[];
  for(const [i,old] of plan.decisions.entries()) {
    const c=chosen[i],framing=presentation[i],options=[];
    const baseline=audit(c,old.sourceUs,framing.keys);
    const alternatives=fixed[i] || c.protect.length?[c]:[c,...pool.filter(x=>!chosen.includes(x) && x.stage===c.stage &&
      c.stage!=='unknown' && x.photo===c.photo && x.episode===c.episode && equal(x.events,c.events) &&
      Number.isSafeInteger(x.atMs))];
    for(const candidate of alternatives) {
      const original=candidate===c;
      if(!original) {
        try {order.verify(chosen.with(i,candidate));} catch {continue;}
      }
      const f=original?framing:{...framing,assetId:candidate.assetId,retainedWidth:candidate.framing.size[0],
        keys:cropTrack(candidate)};
      const cache=new Map();
      for(const a of cuts[i]) for(const b of cuts[i+1]) {
        const n=b-a;
        if(n<=0 || (!fixed[i] && (n<candidate.minFrames || n>candidate.maxFrames))) continue;
        if(!cache.has(n)) cache.set(n,fixed[i]?{sourceUs:old.sourceUs,m:baseline,info:relationSummary(c,old.sourceUs,f),
          full:0,partial:0}:bestWindow(candidate,old,f,n,original,profile,baseline));
        const w=cache.get(n);
        if(!w || w.m.lost) continue;
        const id=choices.length;
        const ref=fixed[i]?old:{...old,assetId:candidate.assetId,evidenceId:candidate.evidenceId,
          timelineFrames:[a,b],sourceUs:w.sourceUs,
          reason:chapterNames[arc[i]]+' · '+f.stage+(w.full?'，保留动作起势、发展和回落。':'，按拍摄顺序衔接。')};
        choices.push({ref,f,c:candidate,info:w.info,metrics:w.m});
        options.push({id,a,b,quality:w.m.score-12*w.partial,stable:w.m.stability??.5,full:w.full,
          preference:preference(w.m,profile),alternate:!original,pair:Number(w.info.visibleTogether>0)});
      }
    }
    requireThat(options.length,'no_safe_story_window_'+(i+1));
    slots.push({chapter:arc[i],options,portrait:c.photo,beforeLine:!!chosen[i+1] && isLine(chosen[i+1])});
  }
  const input={slots,beats,total};
  if(signals) {
    input.semantic={weights:taste.weights,scales};
    for(const [i,slot] of slots.entries()) for(const o of slot.options) {
      const p=choices[o.id];
      const m=p.meaning=meaning(p,signals,beats);
      const share=(o.b-o.a)/total;
      const lead=m.cast.focus==='lead';
      // Project numeric evidence only. The runner never sees identifiers,
      // coordinates, appearance samples, absolute times or utterances.
      const links={};
      if(i) for(const prev of slots[i-1].options) if(prev.b===o.a) {
        const link=relation(choices[prev.id],p);
        links[prev.id]=link?.score??0;
      }
      const full=p.info.events.some(e=>e.state==='complete');
      o.story={links,level:m.intensity,focus:lead?1:m.cast.focus==='group'?.65:0,
        response:Number(m.replies.length>0),
        vector:[slot.portrait?share:0,full?share:0,slot.beforeLine?share:0,
          beats.includes(o.b)?1/(slots.length-1):0,slot.chapter===3?share:0,0,lead?share:0,0]};
    }
  }
  return {input,choices,arc,order,fixed};
}

export async function generate(board) {
  const {run,index,profile}=board;
  const {input,choices,arc,order,fixed}=prepare(board);
  const ranked=await piCompetition(input);
  requireThat(ranked.length>=1,'no_feasible_story');
  const variants=ranked.map(candidate=>{
    const picks=candidate.ids.map((id,i)=>{
      requireThat(input.slots[i].options.some(o=>o.id===id),'unknown_story_option');
      return choices[id];
    });
    const selected=picks.map(p=>p.c);
    const edges=order.verify(selected);
    const plan={...run.plan,baseRevision:0,decisions:picks.map(p=>p.ref)};
    checkPlan(plan,index,{...run.request,acceptance:undefined,baseRevision:0,previousPlan:run.plan});
    const presentation=picks.map(({f,c,metrics})=>({...f,
      elapsed:Math.round((c.atMs-selected[0].atMs)/1000),reviewEdges:metrics.warnings.length>0}));
    for(const [i,isFixed] of fixed.entries()) if(isFixed) requireThat(equal(plan.decisions[i],run.plan.decisions[i]) &&
      equal(presentation[i].keys,run.presentation[i].keys),'locked_story_change');
    const shots=picks.map(({c,info,metrics},i)=>({chapter:arc[i],stage:c.stage,assetId:c.assetId,
      fixed:fixed[i],...info,risks:metrics.warnings,
      connected:i>0 && c.episode===selected[i-1].episode && c.atMs-selected[i-1].atMs<=5*60000}));
    const {ids,...summary}=candidate;
    const narrative={...summary,shots,edges,memoryVersion:profile.version,
      alternatives:input.slots.reduce((n,s)=>n+s.options.length,0)};
    if(input.semantic) {
      narrative.semantics=report(picks,arc);
      narrative.tasteVersion=board.taste.version;
    }
    return {plan,presentation,narrative};
  });
  return variants;
}
