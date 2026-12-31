import assert from 'node:assert/strict';
import { decode } from './mix.mjs';

export function borders(file,cuts=[]) {
  const w=36,h=64,n=w*h;
  const grid=decode(file,['-an','-vsync','0','-vf','scale=36:64,format=gray','-f','rawvideo']);
  assert.equal(grid.length,n*900);
  // The upstream detector samples less frequently than the output fps.
  // Check the strongest local change on the actual 30 fps decode as well.
  const delta=frame=>{
    let sum=0;
    for(let j=frame*n;j<(frame+1)*n;j++) sum+=Math.abs(grid[j]-grid[j-n]);
    return sum/n;
  };
  for (const f of cuts) {
    const change=delta(f);
    assert.ok(change>10 && [-2,-1,1,2].every(i=>delta(f+i)<change),'cut mismatch '+f);
  }
  let black=0;
  for(let i=0;i<900;i++) {
    const f=grid.subarray(i*n,(i+1)*n);
    // Both horizontal strips or both vertical strips must be near-black.
    const dark=part=>part.every(x=>x<=10);
    if((dark(f.subarray(0,w*2)) && dark(f.subarray(-w*2))) ||
       f.every((x,j)=>j%w>=2 && j%w<w-2 || x<=10)) black++;
  }
  return black;
}
