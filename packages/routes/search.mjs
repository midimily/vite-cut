// Trusted Pi Code Mode functions. Integer tokens refer to chronological
// sources, never to file names. The host also verifies every returned cut.
export function castRoutes({cards,total,conflicts}) {
  const feasible=rows=>{
    let lo=0,hi=0;
    for(const c of rows) {
      if(!c.lo) return false;
      if(c.lock) {
        if(c.lock[0]<lo || c.lock[0]>hi) return false;
        lo=hi=c.lock[1];
      } else {lo+=c.lo;hi+=c.hi;}
    }
    return lo<=total && total<=hi;
  };
  const choices=[];
  for(let mask=1;mask<(1<<cards.length);mask++) {
    if(cards.some(c=>c.required && !(mask&(1<<c.id))) ||
       conflicts.some(([a,b])=>(mask&(1<<a)) && (mask&(1<<b)))) continue;
    const rows=cards.filter(c=>mask&(1<<c.id));
    if(rows.length<4 || !feasible(rows)) continue;
    const pivot=rows.findIndex(c=>c.line);
    if(pivot>=0 && (pivot<2 || pivot>=rows.length-1)) continue;
    choices.push(rows);
  }
  const result=[];
  for(const id of ['portrait','atmosphere','event']) {
    const rank=rows=>{
      let score=0;
      const count=test=>rows.filter(test).length;
      const intro=count(c=>c.place);
      const last=rows.at(-1);
      for(const c of rows) {
        score+=c.quality*.02+c.affinity+c.preference-2;
        if(id==='portrait') score+=3*c.human+2*c.action+.7*c.dialogue-1.8*c.place-1.1*c.detail;
        if(id==='atmosphere') score+=2.1*c.place+1.5*c.detail+.9*c.stable+.4*c.warm-.25*c.dialogue+.45*c.photo;
        if(id==='event') score+=3*c.process+2*c.detail-3.5*c.performance-1.2*c.photo*(1-c.result);
      }
      if(id==='portrait') score+=3*rows[0].human+last.human;
      if(id==='atmosphere') score+=2*rows[0].place+last.warm;
      if(id==='event') score+=4*last.result+Number(intro>0)*2.5-Math.max(0,intro-1)*3;
      // Penalise edits that require stretching every available shot.
      return score-.03*Math.max(0,65-rows.reduce((s,c)=>s+c.hi,0)+total);
    };
    const options=choices.map(rows=>({id,ids:rows.map(c=>c.id),merit:rank(rows)}))
      .sort((a,b)=>b.merit-a.merit);
    result.push({id,feasible:options.length,options:options.slice(0,7)});
  }
  return result;
}

// Frame-accurate shortest paths, solved independently between pinned clips.
// Revisions favour short stills, breathing room on the last shot and strong
// onsets. Every duration is backed by a pre-screened source window.
export function paceRoutes({cards,requests,beats,total,weights}) {
  const grid=new Set(beats);
  return requests.map(({ids,id,revision})=>{
    const rows=ids.map(k=>cards[k]);
    const want=(c,i)=>{
      let value=c.photo?87:118;
      if(id==='portrait') value+=40*c.human+30*c.action-16*c.place;
      if(id==='atmosphere') value+=32*c.place+15*c.detail;
      if(id==='event') value+=30*c.process+34*c.detail+10*c.result;
      value+=20*(weights[0]*c.photo+weights[1]*c.action+weights[2]*Number(!!rows[i+1]?.line)+
        weights[4]*Number(i===rows.length-1)+weights[6]*c.human);
      if(revision) {
        if(i===rows.length-1) value=c.photo?98:124;
        else if(c.photo) value=68;
        else if(c.place) value=94;
        else if(c.action) value+=22;
      }
      return value;
    };
    let start=0,first=0;
    const ends=[];
    for(let k=0;k<=rows.length;k++) {
      if(k<rows.length && !rows[k].lock) continue;
      const end=k===rows.length?total:rows[k].lock[0];
      const sub=rows.slice(first,k);
      const sum=sub.reduce((v,c,i)=>v+want(c,first+i),0);
      const targets=sub.map((c,i)=>want(c,first+i)*(end-start)/sum);
      let paths=new Map([[start,{score:0,cuts:[]}]]);
      for(let j=0;j<sub.length;j++) {
        const c=sub[j],next=new Map();
        const left=sub.slice(j+1);
        const lower=end-left.reduce((s,x)=>s+x.hi,0);
        const upper=end-left.reduce((s,x)=>s+x.lo,0);
        for(const [a,path] of paths) {
          for(let b=Math.max(lower,a+c.lo);b<=Math.min(upper,a+c.hi);b++) {
            const n=b-a;
            const quality=c.options[n-c.lo];
            if(quality===null) continue;
            const pace=(n-targets[j])/26;
            const beat=grid.has(b)?(revision?2:1)+.45*weights[3]:0;
            const score=path.score-pace*pace+beat+quality*.065;
            if(!next.has(b) || score>next.get(b).score)
              next.set(b,{score,cuts:[...path.cuts,b]});
          }
        }
        paths=next;
      }
      if(!paths.has(end)) return null;
      ends.push(...paths.get(end).cuts);
      if(k<rows.length) {start=rows[k].lock[1];ends.push(start);first=k+1;}
    }
    return {id,ids,ends,revision};
  });
}
