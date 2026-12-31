// The coordinate system is display-oriented, normalised to the height.
// Tracks never leave a source shot. A wrist is evidence of motion only.
import { position } from '../review/composition.mjs';

const distance=(a,b,aspect)=>Math.hypot((a.x-b.x)*aspect,a.y-b.y);
const mid=(a,b)=>({x:(a.x+b.x)/2,y:(a.y+b.y)/2});
const median=a=>a.toSorted((x,y)=>x-y)[Math.floor(a.length/2)];
const stamp=(t,body)=>({atUs:t,...body});
const usable=p=>p && p.confidence>=.5 && p.x>=0 && p.x<=1 && p.y>=0 && p.y<=1;

function observation(p,aspect) {
  if(!usable(p.ls) || !usable(p.rs)) return;
  const centre=mid(p.ls,p.rs);
  const size=Math.max(distance(p.ls,p.rs,aspect),usable(p.root)?distance(p.root,centre,aspect)*.55:0);
  if(size<.035 || size>.9) return;
  const wrists={};
  for(const side of ['l','r']) {
    const wrist=p[side+'w'],elbow=p[side+'e'];
    if(usable(wrist) && usable(elbow) && distance(wrist,elbow,aspect)<size*2)
      wrists[side]=wrist;
  }
  return {centre,size,wrists};
}

function support(card,t,centre) {
  const s=card.tracks.find(s=>Math.abs(s.atUs-t)<=130000);
  const hits=s?.personCandidates.filter(({sure,body:b})=>sure>=.55 && b.left<=centre.x && b.right>=centre.x &&
    b.top<=centre.y && b.bottom>=centre.y)??[];
  return hits.length===1?hits[0].who:null;
}

// Accept only mutual, unambiguous nearest matches. Occlusion, large scale
// jumps and crossing paths break a track instead of speculating on identity.
export function associate(card) {
  const aspect=9/16/card.framing.size[0];
  const tracks=[];
  let previous=[];
  for(const {atUs,poses} of card.poses) {
    const last=previous[0]?.samples.at(-1).atUs;
    if(last!==undefined && card.cuts?.some(t=>last<t && t<=atUs)) previous=[];
    const people=poses.map(p=>observation(p,aspect)).filter(Boolean)
      .map(p=>stamp(atUs,{...p,concat:support(card,atUs,p.centre)}));
    const edges=[];
    for(const track of previous) for(const person of people) {
      const a=track.samples.at(-1);
      if(atUs-a.atUs>220000 || atUs<=a.atUs) continue;
      const ratio=person.size/a.size;
      const d=distance(person.centre,a.centre,aspect)/Math.max(a.size,person.size);
      if(d>.85 || ratio<.55 || ratio>1.8) continue;
      const cost=d+.3*Math.abs(Math.log(ratio))+
        (person.concat!==null && a.concat!==null && person.concat!==a.concat ? .3 : 0);
      edges.push({track,person,cost});
    }
    previous=people.map(person=>{
      const best=edges.filter(e=>e.person===person).sort((a,b)=>a.cost-b.cost)[0];
      let track=best?.track;
      if(!best || edges.some(e=>e!==best && (e.track===track || e.person===person) && e.cost<best.cost+.12)){
        track={id:tracks.length+1,samples:[]};
        tracks.push(track);
      }
      track.samples.push(person);
      return track;
    });
  }
  return tracks.filter(t=>t.samples.length>=4);
}

function sequences(samples,extract) {
  const segments=[];
  let chunk;
  for(const sample of samples) {
    const v=extract(sample);
    if(!v) {chunk=null;continue;}
    if(!chunk || sample.atUs-chunk.at(-1).atUs>220000) {
      chunk=[];
      segments.push(chunk);
    }
    chunk.push(stamp(sample.atUs,v));
  }
  return segments;
}

// Hysteresis across entry, sustained movement and return. Keep incomplete
// episodes as evidence gaps; the last visible sample isn't a completion.
export function phases(series,{start=.82,active=.32,rest=.73}={}) {
  const smoothed=series.map(({value},i)=>i===0 || i===series.length-1?value:
    median([series[i-1].value,value,series[i+1].value]));
  const events=[];
  let ready=null,peak=null,settle=null;
  const emit=end=>{
    if(peak===null) return;
    const first=ready??0,last=end??series.length-1;
    events.push({startUs:ready===null?null:series[first].atUs,peakUs:series[peak].atUs,
      endUs:end===null?null:series[last].atUs,complete:ready!==null && end!==null,
      span:[series[first].atUs,series[last].atUs],points:series.slice(first,last+1)});
  };
  for(const [i,v] of smoothed.entries()) {
    if(peak===null) {
      if(v>=start && i>0 && smoothed[i-1]>=rest) ready=i;
      if(v<=active && smoothed[i+1]<=active) peak=i;
    } else {
      if(v<smoothed[peak]) peak=i;
      if(v>=rest) {
        if(settle!==null) {
          emit(i);ready=i;peak=null;settle=null;
        } else settle=i;
      } else settle=null;
    }
  }
  emit(null);
  return events;
}

export function actions(card) {
  if(card.photo) return {tracks:[],events:[],pairs:[],evidence:'still'};
  const tracks=associate(card),events=[],pairs=[];
  const aspect=9/16/card.framing.size[0];
  for(const actor of tracks) {
    for(const side of ['l','r']) {
      const groups=sequences(actor.samples,p=>{
        const hand=p.wrists[side];
        if(hand) return {value:(hand.y-p.centre.y)/p.size,xs:[hand.x,p.centre.x]};
      });
      for(const g of groups.filter(g=>g.length>=5)) for(const event of phases(g))
        events.push({...event,kind:'lift',side,actors:[actor.id]});
    }
  }
  // Paired evidence requires overlap, distinct bodies and the same two
  // wrists throughout. Proximity in projection never proves physical contact.
  for(const [i,a] of tracks.entries()) for(const b of tracks.slice(i+1)) {
    const times=new Map(b.samples.map(p=>[p.atUs,p]));
    const common=a.samples.filter(s=>times.has(s.atUs));
    if(common.length<5) continue;
    pairs.push({actors:[a.id,b.id],span:[common[0].atUs,common.at(-1).atUs],samples:common.length});
    for(const left of ['l','r']) for(const right of ['l','r']) {
      const groups=sequences(common,p=>{
        const q=times.get(p.atUs),x=p.wrists[left],y=q.wrists[right];
        const width=(p.size+q.size)/2;
        if(!x || !y || distance(p.centre,q.centre,aspect)<width*.8 ||
          Math.max(p.size,q.size)>Math.min(p.size,q.size)*2) return;
        return {value:distance(x,y,aspect)/width,xs:[x.x,y.x,p.centre.x,q.centre.x]};
      });
      for(const g of groups.filter(g=>g.length>=5)) for(const event of phases(g,{start:1.1,active:.48,rest:.95}))
        if(event.complete) events.push({...event,kind:'approach',actors:[a.id,b.id]});
    }
  }
  return {tracks,events,pairs,evidence:tracks.length?'pose':'insufficient'};
}

export function coverage(event,range,layout) {
  if(!range || event.span[1]<range[0] || event.span[0]>=range[1]) return 'outside';
  if(!event.complete) return 'uncertain';
  if(event.startUs<range[0] || event.endUs>=range[1]) return 'partial';
  const half=layout.retainedWidth/2;
  return event.points.every(p=>p.xs.every(x=>Math.abs(position(layout.keys,p.atUs)-x)<=half))?'complete':'cropped';
}
