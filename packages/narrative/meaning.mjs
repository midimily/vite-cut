import { position } from '../review/composition.mjs';

const clamp=x=>Math.max(0,Math.min(1,x));
const avg=xs=>xs.length?xs.reduce((a,b)=>a+b,0)/xs.length:0;
const round=x=>Math.round(x*1000)/1000;
const median=xs=>xs.toSorted((a,b)=>a-b)[Math.floor(xs.length/2)];
const within=(t,range)=>!range || (t>=range[0] && t<range[1]);
const validPhrases=str=>str.split(/[，。；;！!?？、\n]/).filter(x=>
  !/没|不|未|无|可能|似乎|看起来|像是|也许|疑似|即将|准备要|或|否认/.test(x)).join('。');

export function cues(c,clip) {
  const visual=validPhrases(c.description);
  const line=clip.keepSourceAudio && c.lines?.find(l=>l.id===clip.evidenceId &&
    l.sourceUs[0]>=clip.sourceUs[0] && l.sourceUs[1]<=clip.sourceUs[1]);
  const voice=line?validPhrases(line.data.raw):'';
  const invitation=/吃[饭飯]|开[饭飯]|[開开]席|入座/.test(voice);
  const signal=/开始|開始|出发|出發|预备|預備/.test(voice);
  const answer=/^(好[的啊呀]|来[啦了]|來[啦了]|明白|收到)/.test(voice);
  return {human:/人|男性|女性|男子|女子|男士|女士|观众|选手|儿童|演员/.test(visual),
    smile:/微笑|笑容|大笑|欢笑|笑脸|鼓掌|欢呼|拥抱/.test(visual),
    tense:/哭泣|皱眉|哭声|争吵|争执|紧张/.test(visual),
    reaction:/点头|回头|转身|挥手回应|接过|鼓掌/.test(visual) && !c.photo &&
      within(c.anchor,clip.sourceUs),
    meal:invitation,signal,answer,voice:!!line,
    at:line?line.sourceUs:null};
}

// Match a pose to a Concat track by repeated local overlap. The track number
// alone has no meaning in the next shot. Photos only get a static subject.
export function roles(c,clip,layout,info,hints) {
  const frames=c.tracks.filter(p=>within(p.atUs,clip.sourceUs));
  const people=[];
  const width=layout.retainedWidth;
  const add=(id,seen,action,swatches,support)=>{
    const visible=seen.filter(p=>p.x>=0 && p.x<=1);
    if(!visible.length) return;
    const share=visible.length/seen.length,central=avg(visible.map(p=>1-2*Math.abs(p.x-.5)));
    const size=clamp(avg(visible.map(p=>p.size))/.24);
    const presence=c.photo?1:clamp(visible.length*125000/(clip.sourceUs[1]-clip.sourceUs[0]));
    if(!c.photo && (visible.length<5 || (presence<.16 && !action) || (!hints.human && !action && support<5))) return;
    const weight=round(.32*presence+.18*size+.15*central+.13*share+.16*Number(action)+.06*clamp(support/5));
    const color=swatches.length>=(c.photo?1:3)?swatches[0].map((_,i)=>median(swatches.map(p=>p[i]))):null;
    const stable=color && avg(swatches.map(p=>colorDistance(color,p)))<19;
    people.push({id,weight,action,screenX:round(avg(visible.map(p=>p.x))),visible:visible.length,
      share:round(share),support,color:stable?color:null});
  };
  const screen=(x,t)=>(x-position(layout.keys,t))/width+.5;
  if(c.photo && hints.human) {
    for(const p of frames[0]?.personCandidates??[]) {
      if(p.sure<.65 || p.head.bottom-p.head.top<.06) continue;
      add('s'+p.who,[{x:screen((p.head.left+p.head.right)/2,0),size:p.head.bottom-p.head.top}],
        false,p.clothes?[p.clothes]:[],1);
    }
  }
  for(const t of c.analysis.tracks) {
    const seen=t.samples.filter(s=>within(s.atUs,clip.sourceUs));
    const evidence=info.events.some(e=>e.actors.includes(t.id) && e.state==='complete');
    const supported=seen.filter(p=>p.concat!=null);
    const swatches=[];
    for(const f of frames) {
      const near=supported.filter(p=>Math.abs(p.atUs-f.atUs)<=130000);
      const p=f.personCandidates.find(p=>p.clothes && near.some(s=>s.concat===p.who &&
        s.centre.x>=p.body.left && s.centre.x<=p.body.right &&
        s.centre.y>=p.body.top && s.centre.y<=p.body.bottom));
      if(p) swatches.push(p.clothes);
    }
    add('t'+t.id,seen.map(p=>({x:screen(p.centre.x,p.atUs),size:p.size})),evidence,swatches,supported.length);
  }
  people.sort((a,b)=>b.weight-a.weight);
  const lead=people[0];
  const clear=lead && lead.weight>=.46 && (!people[1] || lead.weight-people[1].weight>=.10);
  const focus=!lead?'unknown':clear?'lead':people.length>1?'group':'uncertain';
  for(const [i,p] of people.entries()) p.role=clear?(i?'support':'lead'):focus;
  return {focus,people};
}

const colorDistance=(a,b)=>avg(a.map((v,i)=>Math.abs(v-b[i])));
const distinct=color=>color && Math.max(...color)-Math.min(...color)>=32;
export function appearance(left,right) {
  const options=[];
  for(const a of left) for(const b of right) {
    if(!distinct(a.color) || !distinct(b.color) || a.share<.65 || b.share<.65) continue;
    const d=colorDistance(a.color,b.color);
    options.push({a,b,d});
  }
  options.sort((x,y)=>x.d-y.d);
  const top=options[0];
  if(!top || top.d>15 || options.slice(1).some(o=>(o.a===top.a || o.b===top.b) && o.d<top.d+9)) return null;
  return {from:top.a.id,to:top.b.id,screenJump:round(Math.abs(top.a.screenX-top.b.screenX))};
}

// A visible action followed by a different actor moving in a short overlap
// is at most a response candidate. Simultaneous lifts cannot qualify.
export function responses(info) {
  const lifts=info.events.filter(e=>e.state==='complete' && e.kind==='lift');
  const out=[];
  for(const b of lifts) {
    const matches=lifts.filter(a=>{
      const [i,j]=[a.actors[0],b.actors[0]];
      const gap=b.startUs-a.peakUs;
      return i!==j && gap>=150000 && gap<=1500000 && info.pairs.some(p=>p.visible>=5 &&
        p.actors.includes(i) && p.actors.includes(j) && p.span[0]<=a.peakUs && p.span[1]>=b.startUs);
    });
    if(matches.length===1) {
      const a=matches[0];
      out.push({from:a.actors[0],to:b.actors[0],atUs:[a.peakUs,b.startUs]});
    }
  }
  return out;
}

// Anchor offsets are removed before computing the gap between visible edits.
// Distinguish an observed workflow, a plausible trigger, and a thematic cut.
export function relation(a,b) {
  const x=a.c,y=b.c;
  if(x.episode!==y.episode || ![x.atMs,y.atMs].every(Number.isSafeInteger) || y.atMs<x.atMs) return null;
  const gap=y.atMs-x.atMs;
  const time=(p,t)=>p.c.atMs+(t-(p.c.anchor??0))/1000;
  const l=a.meaning.hints,r=b.meaning.hints;
  const end=time(a,l.at?.[1]??a.ref.sourceUs?.[1]??0);
  const start=time(b,r.at?.[0]??b.ref.sourceUs?.[0]??0);
  const delay=start-end;
  const workflow=x.events.find(f=>y.events.some(g=>f.workflow===g.workflow && f.phase<g.phase && f.episode===g.episode));
  const match=gap<=300000 && delay>=0?appearance(a.meaning.cast.people,b.meaning.cast.people):null;
  const movement=a.info.events.filter(e=>e.state==='complete' && e.endUs!==null);
  const responseGap=movement.length===1 && r.reaction?y.atMs-time(a,movement[0].endUs):Infinity;
  let kind=null;
  if(delay>=0 && delay<=4500 && l.voice && (l.meal || l.signal) &&
    (r.answer || (r.reaction && y.atMs-end<=4500))) kind='reply';
  else if(delay>=0 && responseGap>=150 && responseGap<=3000 && !match) kind='reaction';
  else if(delay>=0 && delay<=8000 && l.signal && y.events.some(e=>e.workflow==='race' && e.phase===1)) kind='trigger';
  else if(delay>=0 && gap<=300000 && l.meal && y.stage==='table') kind='echo';
  else if(workflow) kind='prerequisite';
  else if(match) kind='wardrobe';
  else if(gap<=300000 && delay>=0) kind='nearby';
  if(!kind) return null;
  const strength={reply:1,reaction:.7,trigger:.85,echo:.45,prerequisite:.5,wardrobe:.25,nearby:0}[kind];
  return {from:x.assetId,to:y.assetId,kind,match,gapMs:Math.round(delay),
    score:round(strength+(match && match.screenJump<.35 ? .25 : 0))};
}

function gainAt(keys,f) {
  const k=keys.findIndex(([at])=>at>=f);
  if(k<0) return keys.at(-1)[1];
  if(!k) return keys[0][1];
  const [a,x]=keys[k-1],[b,y]=keys[k];
  return x+(y-x)*(f-a)/(b-a);
}

// A level of editorial tension, not an estimate of anyone's mental state.
// The curve uses the actual gain envelope and the source window of this cut.
export function meaning(p,signals,beats) {
  const {c,ref,f,info}=p;
  const [a,b]=ref.timelineFrames;
  const hints=cues(c,ref),cast=roles(c,ref,f,info,hints),replies=responses(info);
  const complete=info.events.filter(e=>e.state==='complete');
  const tone=hints.smile && !hints.tense?'warm':hints.tense && !hints.smile?'tense':hints.voice?'call':
    info.visibleTogether?'gather':complete.length?'motion':'neutral';
  const curve=[];
  for(let start=a;start<b;start+=15) {
    const end=Math.min(b,start+15),mid=(start+end)/2;
    const src=frame=>(ref.sourceUs?.[0]??0)+(frame-a)*1e6/30;
    const music=clamp((signals.bedDb[Math.floor(mid/15)]+gainAt(signals.gains,mid)+50)/30);
    const action=complete.some(e=>e.startUs<src(end) && e.endUs>=src(start));
    const speaking=hints.at && hints.at[0]<src(end) && hints.at[1]>src(start);
    const residual=avg(c.samples.filter(s=>within(s.atUs,[src(start),src(end)]) && s.motion)
      .map(s=>clamp(Math.max(...s.motion)/24)));
    const beat=beats.some(t=>t>=start && t<end);
    const strength=.07+.21*music+.07*Number(beat)+.10*clamp((165-(b-a))/95)+.1*residual+
      .16*Number(action)+.35*Number(!!speaking)+.10*Number(info.visibleTogether>0)+
      .11*Number(hints.smile || hints.tense)+.09*Number(replies.length>0);
    curve.push({start,end,level:Math.round(100*clamp(strength))});
  }
  const intensity=round(curve.reduce((s,t)=>s+t.level*(t.end-t.start),0)/(b-a)/100);
  return {hints,cast,replies,tone,intensity,curve};
}

export function report(picks,arc) {
  const links=[];
  for(const [i,p] of picks.entries()) for(let j=0;j<i;j++) {
    const link=relation(picks[j],p);
    if(link && (i===j+1 || link.match || link.kind==='prerequisite')) links.push(link);
  }
  const shots=picks.map(({meaning:m,ref},i)=>({
    focus:m.cast.focus,people:m.cast.people.map(({color,...person})=>person),
    tone:m.tone,intensity:m.intensity,replies:m.replies,chapter:arc[i],
    seconds:round((ref.timelineFrames[1]-ref.timelineFrames[0])/30)}));
  const curve=picks.flatMap((p,i)=>p.meaning.curve.map(t=>({...t,shot:i})));
  const peak=curve.reduce((a,b)=>a.level>=b.level?a:b);
  const chapters=[0,1,2,3].map(chapter=>{
    const rows=curve.filter(r=>arc[r.shot]===chapter);
    const frames=rows.reduce((s,r)=>s+r.end-r.start,0);
    return {level:Math.round(rows.reduce((s,r)=>s+r.level*(r.end-r.start),0)/frames),
      secondsPerShot:round(frames/30/arc.filter(c=>c===chapter).length)};
  });
  return {shots,curve,peak,chapters,links};
}
