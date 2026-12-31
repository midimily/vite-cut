// All positions are in display coordinates, after the rotation matrix.
import { requireThat } from '../agent/guard.mjs';
const clamp=x=>Math.min(1,Math.max(0,x));
const mean=xs=>xs.length?xs.reduce((a,b)=>a+b,0)/xs.length:null;
const round=x=>x===null?null:+x.toFixed(4);
const within=(t,range)=>!range || (range[0]<=t && t<range[1]);
export function position(keys,t) {
  const i=keys.findIndex(k=>k.atUs>=t);
  if(i<0) return keys.at(-1).x;
  if(!i) return keys[0].x;
  const a=keys[i-1],b=keys[i];
  return a.x+(t-a.atUs)/(b.atUs-a.atUs)*(b.x-a.x);
}
const overlap=(l,r,x,w)=>clamp((Math.min(r,x+w/2)-Math.max(l,x-w/2))/(r-l));
const visible=(values,x,w)=>values.map((_,i)=>overlap(i/values.length,(i+1)/values.length,x,w));

// Require persistent and plausible tracks. Rank by time, head area and
// confidence inside one shot only. A high rank is not speaker identification.
export function audit(card,range,keys,focus) {
  const w=card.framing.size[0];
  requireThat(keys.length && keys[0].atUs===0 && keys.every((k,i)=>k.x>=w/2 && k.x<=1-w/2 &&
    Number.isSafeInteger(k.atUs) && (!i || keys[i-1].atUs<k.atUs)),'invalid_crop_track');
  const relevant=card.tracks.filter(s=>within(s.atUs,range));
  const tracks=new Map();
  for(const s of relevant) for(const p of s.personCandidates) {
    const {left,right,top,bottom}=p.head;
    if(p.sure<0.60 || bottom-top<0.045 || right-left<0.025) continue;
    const x=position(keys,s.atUs);
    const seen=overlap(left,right,x,w);
    const row=tracks.get(p.who)??{who:p.who,rank:0,coverage:[],cut:[]};
    row.rank+=p.sure*Math.sqrt((right-left)*(bottom-top));
    row.coverage.push(seen);
    if(seen<0.95) row.cut.push(s.atUs);
    tracks.set(p.who,row);
  }
  const subjects=[...tracks.values()].filter(r=>r.coverage.length>=(card.photo?1:Math.max(3,relevant.length*.18)))
    .sort((a,b)=>b.rank-a.rank);
  const primary=focus==null?subjects[0]:subjects.find(r=>r.who===focus);
  const group=subjects.filter(r=>r.rank>=subjects[0].rank*.22);
  const visibility=mean(primary?.coverage??[]);
  const people=mean(group.map(r=>mean(r.coverage)));
  const signals=card.samples.filter(s=>within(s.atUs,range));
  const action=[],detail=[],movement=[];
  for(const s of signals) {
    const x=position(keys,s.atUs);
    const bins=visible(s.edges,x,w);
    if(s.motion) {
      const total=s.motion.reduce((a,b)=>a+b,0);
      if(total>0) action.push({atUs:s.atUs,value:s.motion.reduce((sum,v,i)=>sum+v*bins[i],0)/total});
    }
    const span=bins.slice(1,-1).reduce((a,b)=>a+b,0);
    detail.push(clamp(s.edges.reduce((sum,v,i)=>sum+v*bins[i],0)/span/22));
    movement.push(1-s.unsteadiness);
  }
  // Do not prefer moving scenery to the subject, or award points for
  // "no lost action" in a photo or a fast pan with insufficient evidence.
  const motion=action.length>=Math.max(3,signals.length*.12)?mean(action.map(a=>a.value)):null;
  const stability=mean(movement),clarity=mean(detail);
  const looseGroup=group.length>1 && people<0.75;
  const primaryCut=primary && primary.cut.length>primary.coverage.length*.15;
  const warnings=[];
  const pins=card.protect??[];
  const lost=pins.filter(({atUs,left,right})=>!within(atUs,range) ||
    overlap(left,right,position(keys,atUs),w)<0.999).length;
  if(lost) warnings.push('指定的人物或动作区域被裁掉');
  if(primaryCut) warnings.push('主体候选有出框风险');
  if(looseGroup) warnings.push('多人分处画面两侧');
  if(w<1 && motion!==null && motion<0.5) warnings.push('局部运动多在裁框外');
  if(w<1 && motion===null && (!card.photo || card.stage==='raise')) warnings.push('动作位置证据不足');
  if(clarity!==null && clarity<0.36) warnings.push('细节偏少');
  if(stability!==null && stability<0.38) warnings.push('画面变化较快');
  if(w<1 && card.photo && /旁边|多人|几人|两人/.test(card.description) && subjects.length<2)
    warnings.push('旁人未被可靠定位');
  const metrics={visibility:round(visibility),people:round(people),motion:round(motion),detail:round(clarity),
    stability:round(stability),subjects:group.length,personSamples:primary?.coverage.length??0,
    primaryCuts:primary?.cut.length??0,motionSamples:action.length,firstRiskUs:primary?.cut[0]??null};
  const score=100-35*(1-(visibility??1))-16*(1-(people??1))-19*(1-(motion??0.5))-
    14*(1-(clarity??0.5))-16*(1-(stability??0.5));
  return {...metrics,focus:primary?.who??null,lost,score:round(score-60*lost),warnings};
}
