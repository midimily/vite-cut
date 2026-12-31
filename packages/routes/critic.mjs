// Host-side reduction. Cross-shot rules, clocks, pose and visible subject
// evidence are already checked. Only aggregates enter the Pi critique.
import { bonus } from '../craft/memory.mjs';
import { runLocal } from '../narrative/competition.mjs';

export function evidence(n,metrics) {
  const {semantics:s,shots}=n;
  const duration=i=>n.ends[i]-(n.ends[i-1]??0);
  const chapter=s.chapters.map(c=>c.level);
  const first=shots[0],last=shots.at(-1);
  const hold=shots.map((x,i)=>({duration:duration(i),fixed:x.fixed,
    still:x.assetId.startsWith('p'),lead:s.shots[i].focus==='lead',
    place:x.stage==='outside',motionRisk:x.risks.includes('局部运动多在裁框外')}));
  const hasSetup=s.links.some(l=>l.kind==='prerequisite');
  const hasResponse=s.links.some(l=>['echo','reply','reaction','trigger'].includes(l.kind));
  const hasAction=n.full>0;
  const hasScene=hold.some(h=>h.place);
  const close=last.stage==='raise' || s.shots.at(-1).tone==='warm';
  const focus=n.id==='event'?Number(hasSetup)+Number(hasResponse)+Number(close):
    n.id==='portrait'?Number(hasAction)+Number(hold[0].lead)+Number(hold.at(-1).lead):
    Number(hasScene)+Number(first.stage==='outside')+Number(n.route.sound.bridges.length>0);
  const {visual=n.craft,...technical}=metrics??{};
  const craft=visual?{...visual.language,quality:visual.quality,bonus:bonus(visual.features,n.craft.memory)}:null;
  return {hold,focus,close,chapter,craft,peak:shots[s.peak.shot].chapter,
    quality:n.route.quality,hits:n.onBeat,observed:metrics?technical:null};
}

// Review all the way through the landing. A projected alternative can only
// trigger another render. A replacement must then pass the same real checks.
export function critique(rows) {
  return rows.map(({hold,focus,close,chapter,peak,quality,hits,observed,craft})=>{
    const notes=[];
    const cost=(reason,value)=>{if(value>0) notes.push({reason,value:Math.round(value*100)/100});};
    cost('missingLink',(3-focus)*5);
    let opening=0;
    for(const h of hold) {if(!h.place) break; opening+=h.duration;}
    cost('lateSubject',Math.max(0,opening-238)*.1);
    cost('weakPeak',Math.max(0,7-(chapter[2]-Math.max(chapter[0],chapter[1])))*.7);
    if(peak!==2) cost('earlyPeak',5);
    if(!close) cost('unresolved',3);
    const tail=hold.at(-1);
    if(!tail.fixed) {
      cost('shortEnding',Math.max(0,75-tail.duration)*.16);
      cost('longEnding',Math.max(0,tail.duration-(tail.still?110:170))*.15);
    }
    for(const [i,h] of hold.entries()) {
      if(h.fixed) continue;
      if(h.still && i!==hold.length-1) cost('longStill',Math.max(0,h.duration-103)*.13);
      if(h.motionRisk) cost('edgeHold',Math.max(0,h.duration-163)*.16);
      if(h.place && !i) cost('slowOpening',Math.max(0,h.duration-166)*.1);
      if(observed && !h.still && observed.motion[i]<.45 && h.duration>120) cost('frozen',4);
    }
    if(observed) {
      if(observed.black || observed.cutMisses || observed.clipped) cost('mediaFault',40);
      if(observed.peakChapter!==2 && observed.audioLift<2) cost('flatMix',4);
      if(observed.tailDrop<4) cost('hardTail',5);
    }
    if(craft) {
      cost('visualLoss',Math.max(0,.94-craft.quality)*18);
      cost('sameScale',craft.repeated*1.6);
      for(const name of craft.issues) cost(name,['axisRisk','lookRisk'].includes(name)?2:1);
    }
    const language=craft?craft.bonus+3*(craft.flow-.5)+4*(craft.quality-.9)+Math.min(2,craft.matches*.8)+craft.changes/Math.max(1,craft.known):0;
    const score=60+language+.26*quality+9*hits/(hold.length-1)+5*focus/3-notes.reduce((s,n)=>s+n.value,0);
    return {score:Math.round(score*100)/100,notes};
  });
}

export async function grade(candidates,measurements=[]) {
  return runLocal(candidates.map((n,i)=>evidence(n,measurements[i])),critique);
}

export function replacement(before,candidates) {
  const issues=new Set(before.notes.map(n=>n.reason));
  const improvement=r=>r.notes.filter(n=>issues.has(n.reason)).reduce((v,n)=>v+n.value,0);
  return candidates.map((r,i)=>({r,i})).filter(({r})=>r.score>=before.score+1 &&
    improvement(r)<improvement(before) && !r.notes.some(n=>n.reason==='mediaFault'))
    .sort((x,y)=>y.r.score-x.r.score)[0]?.i??-1;
}

export const noteLabels={visualLoss:'曝光或构图风险',sameScale:'连续三镜景别重复',axisRisk:'主体位置或运动方向跳变',
  lookRisk:'头部朝向衔接待核',jumpCut:'相近景别疑似跳切',exposureJump:'明暗突变',colorJump:'色调突变',centreJump:'视觉重心跳变',
  missingLink:'叙事线索不足',lateSubject:'连续外景推迟主体出现',weakPeak:'高潮与前段强度差较小',earlyPeak:'最强画面偏离高潮段',
  unresolved:'收束线索较弱',shortEnding:'尾镜停留偏短',longEnding:'尾镜停留偏长',longStill:'静态照片停留较长',
  edgeHold:'边缘动作有裁切风险的镜头停留较长',slowOpening:'外景开场偏长',frozen:'视频长时间变化很小',
  mediaFault:'成片切点、边带或电平异常',flatMix:'高潮的声音层次偏弱',hardTail:'尾音衰减不足'};
