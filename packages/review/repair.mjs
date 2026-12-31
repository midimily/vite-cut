import { isDeepStrictEqual as same } from 'node:util';
import { inferEvents,relations } from '../agent/events.mjs';
import { requireThat } from '../agent/guard.mjs';
import { cropTrack } from '../agent/continuity.mjs';
import { audit } from './composition.mjs';
import { decisionKey,preference } from './memory.mjs';

export function contextualize(cards,rules) {
  const {protect=[],episodes={},before=[]}=rules;
  const ids=cards.map(c=>c.assetId);
  requireThat(Object.keys(rules).every(k=>['protect','episodes','before'].includes(k)) &&
    Object.entries(episodes).every(([id,v])=>ids.includes(id) && typeof v==='string' && v.length>0 && v.length<81) &&
    Array.isArray(before) && before.every(p=>Array.isArray(p) && p.length===2) &&
    Array.isArray(protect) && protect.length<=100,'invalid_review_rules');
  for(const p of protect) {
    const c=cards.find(c=>c.assetId===p.assetId);
    requireThat(c && [p.left,p.right].every(Number.isFinite) && p.left>=0 && p.left<p.right && p.right<=1 &&
      Number.isSafeInteger(p.atUs) && (c.photo?p.atUs===0:p.atUs>=c.bounds[0] && p.atUs<c.bounds[1]),'invalid_protected_region');
  }
  return cards.map(c=>{
    const episode=episodes[c.assetId]??'default';
    const events=inferEvents(c.description,{stage:c.stage,episode});
    return {...c,episode,protect:protect.filter(r=>r.assetId===c.assetId),events};
  });
}

function ranges(card,clip,sameSource) {
  if(card.photo) return [null];
  const duration=clip.sourceUs[1]-clip.sourceUs[0];
  const [a,b]=card.bounds;
  const starts=new Set(sameSource?[clip.sourceUs[0]]:[]);
  // Leave at least a quarter second of context on both sides of the
  // approved visual anchor. Never extrapolate a description to another shot.
  const lo=Math.max(a,card.anchor-duration+250000);
  const hi=Math.min(b-duration,card.anchor-250000);
  for(let t=lo;t<=hi;t+=250000) starts.add(t);
  return [...starts].map(t=>[t,t+duration]);
}

// Intersect the feasible crop intervals backwards, then follow the front
// edge only as far as necessary. Cap travel at 10% of source width/sec.
function follow(c,range,focus,bias) {
  const half=c.framing.size[0]/2;
  const offsets=[range[0],...c.tracks.map(s=>s.atUs).filter(t=>t>range[0] && t<range[1]),range[1]];
  const boxes=offsets.map(atUs=>{
    const sample=c.tracks.find(s=>s.atUs===atUs);
    const head=sample?.personCandidates.find(p=>p.who===focus && p.sure>=.6)?.head;
    return {atUs,left:head?Math.max(half,head.right-half):half,
      right:head?Math.min(1-half,head.left+half):1-half};
  });
  for(let i=boxes.length-2;i>=0;i--) {
    const a=boxes[i],b=boxes[i+1],step=(b.atUs-a.atUs)/1e7;
    a.left=Math.max(a.left,b.left-step);
    a.right=Math.min(a.right,b.right+step);
    if(a.left>a.right) return null;
  }
  const keys=[];
  for(const {atUs,left,right} of boxes) {
    const prev=keys.at(-1);
    const step=prev?(atUs-prev.atUs)/1e7:1;
    const target=Math.min(right,Math.max(left,bias));
    const x=prev?Math.min(prev.x+step,Math.max(prev.x-step,target)):target;
    if(!prev && atUs) keys.push({atUs:0,x});
    keys.push({atUs,x});
  }
  return keys;
}
function crops(c,original,range,focus) {
  const w=c.framing.size[0];
  const keys=[original??cropTrack(c)];
  if(w<1) {
    for(let i=0;i<=24;i++) {
      const x=w/2+(1-w)*i/24;
      keys.push([{atUs:0,x}]);
      if(range && c.stage!=='outside') {
        if(focus!=null) {
          const track=follow(c,range,focus,x);
          if(track) keys.push(track);
        }
        const [a,b]=range;
        for(const d of [-.24,-.16,-.08,.08,.16,.24]) {
          if(x+d<w/2 || x+d>1-w/2 || Math.abs(d)>.09*(b-a)/1e6) continue;
          keys.push([{atUs:0,x},...(a?[{atUs:a,x}]:[]),{atUs:b,x:x+d}]);
        }
      }
    }
  }
  return keys;
}

function admissible(base,m,sameSource) {
  if(m.lost) return false;
  if(base.visibility!==null && (m.visibility===null || m.visibility<base.visibility-.01)) return false;
  if(sameSource && base.personSamples && m.personSamples<Math.ceil(.7*base.personSamples)) return false;
  if(base.people!==null && (m.people===null || m.people<base.people-.03)) return false;
  if(base.motion!==null && (m.motion===null || m.motion<base.motion)) return false;
  if(base.detail!==null && (!(m.detail>0) || m.detail<base.detail-.12)) return false;
  return true;
}

const protectedClip=(clip,plan)=>clip.keepSourceAudio || plan.lockedRanges.some(([a,b])=>
  a<clip.timelineFrames[1] && b>clip.timelineFrames[0]);
const sameRole=(a,b)=>a.stage===b.stage && a.photo===b.photo && a.episode===b.episode &&
  (a.stage!=='unknown' || a.events.length>0) && same(a.events,b.events);

// A controlled local tool. The model cannot expand the scope or modify
// timeline positions, locks, the audio track, or decisions confirmed by a user.
export function repair({plan,presentation,cards,profile,rules={},revision}) {
  const pool=contextualize(cards,rules);
  const order=relations(pool,rules.before);
  const output=structuredClone(plan),layout=structuredClone(presentation);
  const picked=plan.decisions.map(clip=>pool.find(c=>c.evidenceId===clip.evidenceId && c.assetId===clip.assetId));
  requireThat(picked.every(Boolean) && layout.length===picked.length,'missing_card');
  order.verify(picked);
  const shots=[];
  output.baseRevision=revision;
  for(const [i,clip] of plan.decisions.entries()) {
    const card=picked[i],f=presentation[i];
    const key=decisionKey(clip,f),vote=profile.votes[key];
    const base=audit(card,clip.sourceUs,f.keys);
    const lock=protectedClip(clip,plan);
    const row={number:i+1,assetId:card.assetId,original:key,before:base,after:base,decision:key,alternatives:0,
      status:lock?'locked':vote==='accept'?'accepted':vote==='reject'?'rejected':base.warnings.length?'review':'keep'};
    shots.push(row);
    if(lock || vote==='accept' || (vote!=='reject' && !base.warnings.length)) continue;
    let winner;
    for(const alt of pool) {
      const current=alt===card;
      if(!current && (picked.includes(alt) || !sameRole(card,alt) || card.protect.length ||
        !Number.isSafeInteger(alt.atMs))) continue;
      const trial=picked.with(i,alt);
      try {order.verify(trial);} catch {continue;}
      for(const range of ranges(alt,clip,current)) for(const keys of crops(alt,current?f.keys:null,range,current?base.focus:null)) {
        if(current && same(range,clip.sourceUs) && same(keys,f.keys)) continue;
        const choice={...clip,assetId:alt.assetId,evidenceId:alt.evidenceId,sourceUs:range};
        const framing={...f,assetId:alt.assetId,keys,retainedWidth:alt.framing.size[0]};
        const id=decisionKey(choice,framing);
        if(profile.votes[id]==='reject') continue;
        row.alternatives++;
        const m=audit(alt,range,keys,current?base.focus:undefined);
        if(!admissible(base,m,current)) continue;
        if(m.score<base.score+(vote==='reject'?0:3)) continue;
        const value=m.score+preference(m,profile)+(profile.votes[id]==='accept'?2:0)
          -(current?0:1)-(same(range,clip.sourceUs)?0:.5);
        if(!winner || value>winner.value) winner={value,m,id,alt,choice,framing};
      }
    }
    if(winner) {
      const {alt,m,id,choice,framing}=winner;
      const status=alt!==card?'replace':same(choice.sourceUs,clip.sourceUs)?'reframe':
        same(f.keys,framing.keys)?'trim':'trimAndReframe';
      const action={replace:'同类换镜',reframe:'重新取景',trim:'调整源片区间',trimAndReframe:'调整源片区间和取景'}[status];
      choice.reason=f.stage+' · '+action+'，保留证据帧和原切点。';
      framing.reviewEdges=m.warnings.length>0;
      Object.assign(row,{status,decision:id,after:m,assetId:alt.assetId});
      output.decisions[i]=choice;
      picked[i]=alt;
      layout[i]=framing;
    }
  }
  const edges=order.verify(picked);
  layout.forEach((f,i)=>{ f.elapsed=Math.round((picked[i].atMs-picked[0].atMs)/1000); });
  return {plan:output,presentation:layout,review:{shots,edges,memoryVersion:profile.version,
    feedbackCount:profile.count,changes:shots.filter(s=>s.original!==s.decision).map(s=>s.number)}};
}
