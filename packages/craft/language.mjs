import { mean,quality,shotStats } from './visual.mjs';

const round=x=>Math.round(1000*x)/1000;
const sizes={establishing:0,wide:0,medium:1,close:2};
const levels=(a,b)=>a in sizes && b in sizes?Math.abs(sizes[a]-sizes[b]):null;

// Compare the edge of the outgoing shot to the edge actually entering.
// A common episode alone never proves a shared screen axis, speaker or gaze.
export function cut(a,b,link,edge) {
  const l=a.outgoing,r=b.incoming;
  const adjacent=!!link && link.gapMs>=0 && link.gapMs<=4500;
  const partner=adjacent && ['reply','reaction'].includes(link.kind) && !link.match;
  const same=adjacent && !!link.match;
  const travel=l.travel*r.travel,look=l.heading*r.heading;
  const eyeline=(!partner && !same) || !look?'unknown':
    (partner?look<0:look>0)?'compatible':'review';
  const axis=!same?'unknown':link.match.screenJump>.45 || travel<0?'review':'consistent';
  const action=adjacent && edge?.left && edge.left===edge.right?'gesture':
    adjacent && link.kind==='reaction'?'response':'unknown';
  const movement=same && travel?(travel>0?'aligned':'opposed'):'unknown';
  const light=round(Math.abs(l.luma-r.luma));
  const color=round(Math.hypot(l.u-r.u,l.v-r.v));
  const drift=l.centre && r.centre?round(Math.hypot(l.centre[0]-r.centre[0],l.centre[1]-r.centre[1])):null;
  const step=levels(a.scale,b.scale);
  const issues=[];
  if(adjacent && light>52) issues.push('exposureJump');
  if(adjacent && color>36) issues.push('colorJump');
  if(adjacent && drift>.32 && !partner) issues.push('centreJump');
  if(axis==='review' || movement==='opposed') issues.push('axisRisk');
  if(eyeline==='review') issues.push('lookRisk');
  if(same && step===0 && action==='unknown' && movement!=='aligned') issues.push('jumpCut');
  return {step,light,color,drift,eyeline,axis,action,movement,issues};
}

export function assemble(shots,links,edges) {
  const cuts=shots.slice(1).map((b,i)=>cut(shots[i],b,links[i],edges[i]));
  const repeated=cuts.filter((c,i)=>c.step===0 && cuts[i-1]?.step===0).length;
  const known=cuts.filter(c=>c.step!==null);
  const changes=known.filter(c=>c.step>0).length;
  // Reward coherent transitions gently even across time ellipses. These
  // are a preference, never evidence of a continuity mistake.
  const flow=round(mean(cuts.map(c=>1-Math.min(1,c.light/160+c.color/125+(c.drift??0)))));
  const language={repeated,changes,flow,known:known.length,issues:cuts.flatMap(c=>c.issues),
    matches:cuts.filter(c=>c.action!=='unknown' || c.movement==='aligned').length};
  const features={
    composition:mean(shots.map(s=>s.placement??s.balance)),
    light:mean(shots.map(s=>s.luma/255)),
    palette:mean(shots.map(s=>Math.min(1,s.saturation/128))),
    scale:known.length?changes/known.length:null,
    continuity:flow,
    close:mean(shots.map(s=>Number(s.scale==='close')))
  };
  for(const k of Object.keys(features)) if(features[k]!==null) features[k]=round(features[k]);
  return {shots,cuts,language,features,quality:round(mean(shots.map(quality)))};
}

export function connections(n) {
  return n.shots.slice(1).map((s,i)=>n.semantics.links.find(l=>l.from===n.shots[i].assetId && l.to===s.assetId));
}

export function compose(picks,n,memory) {
  const shots=picks.map(({c,ref})=>shotStats(c,ref.sourceUs));
  const gesture=(p,left)=>p.info.events.find(e=>e.state==='complete' &&
    (left?p.ref.sourceUs[1]-e.endUs:e.startUs-p.ref.sourceUs[0])<=500000)?.kind??null;
  const edges=picks.slice(1).map((p,i)=>({left:gesture(picks[i],true),right:gesture(p,false)}));
  return {...assemble(shots,connections(n),edges),edges,memory};
}
