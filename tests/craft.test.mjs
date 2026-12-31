import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { mkdirSync,mkdtempSync,writeFileSync,rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { frameStats,shotStats,masterStats,sampleFilm,quality } from '../packages/craft/visual.mjs';
import { cut,assemble } from '../packages/craft/language.mjs';
import { ratings,bonus,delta } from '../packages/craft/memory.mjs';
import { diagnose,issue } from '../packages/craft/story.mjs';
import { semanticJudge,semanticProjection,interpretReply } from '../packages/narrative/judge.mjs';
import { samplePath,freezeAnalysis } from '../packages/narrative/sources.mjs';
import { hash } from '../packages/media-index/contract.mjs';
import { critique } from '../packages/routes/critic.mjs';
import { ratingPanel,ratingScript } from '../packages/craft/panel.mjs';

const bytes=36*64*3;
const solid=n=>Buffer.alloc(bytes,n);
function scene() {
  const rgb=solid(80);
  for(let row=12;row<42;row++) for(let col=22;col<32;col++) {
    const i=(row*36+col)*3;
    rgb[i]=234;rgb[i+1]=155;rgb[i+2]=33;
  }
  return rgb;
}
const stats=frameStats(scene());
const row=(height=.15,heading=1,single=true)=>({...stats,head:{height,heading,single,placement:1,x:.45}});
const shot=(height,heading,single)=>shotStats({film:Array.from({length:6},()=>row(height,heading,single))},null);

test('exposure, palette and centre measured on pixels, uniform frames have no invented centre',()=>{
  assert.equal(frameStats(solid(1)).centre,null);
  assert.equal(frameStats(solid(254)).clip,1);
  assert.ok(stats.centre[0]>.65 && stats.centre[1]<.5);
  assert.ok(stats.saturation>0 && stats.v>0 && stats.u<0);
  assert.ok(quality({...stats,placement:null})>quality({...frameStats(solid(0)),placement:null}));
  assert.throws(()=>frameStats(Buffer.alloc(1)));
});

test('only the chosen crop counts, including which head is shown',()=>{
  const subject={x:.75,y:.4,height:.32,width:.1,heading:1};
  const c={photo:true,description:'人物',assetId:'p001',subjects:[{atUs:0,subjects:[subject]}]};
  const raw=Buffer.alloc(bytes*2);
  for(let i=0;i<64;i++) raw.fill(200,(i*72+36)*3,(i+1)*72*3);
  const sample=x=>sampleFilm(c,{presentation:[{assetId:c.assetId,retainedWidth:.5,keys:[{atUs:0,x}]}]},raw,72,64,0)[0];
  assert.equal(sample(.25).head,null);
  assert.equal(sample(.25).luma,0);
  assert.equal(sample(.75).luma,200);
  assert.equal(sample(.75).head.x,.5);
});

test('stable head size orders scale, crowds, single samples and no faces do not invent gaze',()=>{
  assert.deepEqual([.08,.17,.29].map(h=>shot(h).scale),['wide','medium','close']);
  assert.equal(shot(.2,-1,false).incoming.heading,0);
  const sparse={film:[row(.2),{...stats,head:null},{...stats,head:null}]};
  assert.equal(shotStats(sparse,null).scale,'unknown');
  assert.equal(shotStats(sparse,null).incoming.heading,0);
  assert.equal(shotStats({stage:'outside',film:[{...stats,head:null}]},null).scale,'establishing');
  assert.throws(()=>shotStats({film:[]},null));
});

test('measure every exported frame separately and do not smear over a cut',()=>{
  const [a,b]=masterStats(Buffer.concat([solid(5),scene(),solid(201)]),
    [{timelineFrames:[0,2]},{timelineFrames:[2,3]}],[shot(.1),shot(.2)]);
  assert.equal(a.frames,2);assert.equal(b.frames,1);
  assert.equal(a.clip,.5);assert.equal(b.luma,201);
  assert.equal(a.outgoing.luma,a.luma);assert.equal(b.incoming.luma,201);
});

test('opposite looks for partners, same look for a possible continuing subject, no claim over an ellipsis',()=>{
  const a=shot(.09,1),b=shot(.2,-1);
  const partner={kind:'reply',gapMs:800,match:null};
  assert.equal(cut(a,b,partner).eyeline,'compatible');
  assert.equal(cut(a,a,partner).eyeline,'review');
  const same={kind:'wardrobe',gapMs:600,match:{screenJump:.6}};
  const risk=cut(a,b,same);
  assert.equal(risk.axis,'review');assert.ok(risk.issues.includes('lookRisk'));
  const far=cut(a,b,{...same,gapMs:122000},{left:'lift',right:'lift'});
  assert.equal(far.action,'unknown');assert.equal(far.eyeline,'unknown');
  assert.equal(far.axis,'unknown');assert.deepEqual(far.issues,[]);
});

test('motion, gesture and colour continuity require local evidence and influence ranking',()=>{
  const a=shot(.1),b=shot(.1);
  a.outgoing.travel=1;b.incoming.travel=-1;
  b.incoming.u=100;b.incoming.luma=230;
  const link={kind:'wardrobe',gapMs:80,match:{screenJump:.05}};
  const c=cut(a,b,link,{left:'lift',right:'lift'});
  assert.equal(c.action,'gesture');assert.equal(c.movement,'opposed');
  assert.ok(c.issues.includes('axisRisk') && c.issues.includes('exposureJump') && c.issues.includes('colorJump'));
  const repeated=assemble([a,b,b],[link,link],[{},{}]);
  const mixed=assemble([a,shot(.18),shot(.32)],[],[]);
  assert.equal(repeated.language.repeated,1);assert.equal(mixed.language.changes,2);
  const [one,two]=critique([repeated,mixed].map(s=>({hold:[{fixed:true},{fixed:true}],focus:3,close:true,
    chapter:[10,20,50,20],peak:2,quality:90,hits:1,craft:{...s.language,quality:s.quality,bonus:0}})));
  assert.ok(one.score<two.score && one.notes.some(n=>n.reason==='sameScale'));
});

const review={shots:[{assetId:'v001',timelineFrames:[0,200],keepSourceAudio:true,
  dialogue:[{required:true,clipped:false,timelineFrames:[120,190],evidenceId:'only'}]},
  {assetId:'v002',timelineFrames:[200,350]}],
  narrative:{shots:[{assetId:'v001'},{assetId:'v002'}],semantics:{shots:[{},{}],
    links:[{from:'v001',to:'v002',kind:'echo',gapMs:123234}]}}};
const index={assets:[{id:'v001',events:[{id:'only',type:'dialogue',data:{raw:'某某，吃飯了！其他隐私'}}]}]};
const ids=['v001','v002'];
const q=issue(review,diagnose(review),index,['only']);
test('only an unresolved directly adjacent, authorised invitation reaches the semantic gate',async()=>{
  assert.deepEqual(q,{from:'v001',to:'v002',cutFrame:200,lineEndFrame:190,gapSeconds:120,phrase:'吃飯了'});
  assert.equal(issue(review,diagnose(review),index,[]),null);
  for(const change of [r=>r.shots[0].dialogue[0].clipped=true,r=>r.narrative.semantics.links[0].kind='reply',
    r=>r.shots[0].dialogue[0].timelineFrames[1]=140,r=>r.narrative.semantics.links[0].gapMs=100]) {
    const copy=structuredClone(review);change(copy);
    assert.equal(diagnose(copy).gaps.length,0);
  }
  assert.equal((await semanticJudge(null,null,{approve:'unused'})).calls,0);
  assert.equal((await semanticJudge({opts:{ids}},q)).mode,'local-unresolved');
  await assert.rejects(semanticJudge({opts:{ids},run:{request:{keep:[]}},index},q,{approve:'unused'}));
});

test('projection drops private properties and rejects invalid IDs, unrestricted dialogue and unbounded times',()=>{
  assert.deepEqual(semanticProjection({...q,path:'/secret',notes:'private',pixels:'RGB'},ids),q);
  for(const edit of [{from:'v777'},{to:'path'},{cutFrame:901},{phrase:'吃飯了，地址'},{gapSeconds:-1},
    {gapSeconds:NaN},{lineEndFrame:123}]) assert.throws(()=>semanticProjection({...q,...edit},ids));
});

function workspace(t) {
  const dir=mkdtempSync(join(tmpdir(),'craft-test-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  mkdirSync(join(dir,'.vite-cut-index'));
  return dir;
}
test('new detector and Concat cache are disjoint and replay validates immutable sample content',t=>{
  const project=workspace(t),cards=[{assetId:'v001',evidenceId:'a'}];
  const old=join(project,'framing-v001.json');
  assert.notEqual(samplePath(project,'v001',true),old);
  assert.notEqual(samplePath(project,'v001',false),samplePath(project,'v001',true));
  assert.throws(()=>samplePath(project,'../v001',true));
  writeFileSync(old,'{"geometry":1}');
  const data=freezeAnalysis(project,cards),key=hash(data),path=join(project,'craft-samples-'+key+'.json');
  writeFileSync(path,JSON.stringify(data));writeFileSync(old,'{"geometry":2}');
  assert.deepEqual(freezeAnalysis(project,cards,key),data);
  assert.throws(()=>freezeAnalysis(project,[{...cards[0],evidenceId:'b'}],key));
  writeFileSync(path,'{}');assert.throws(()=>freezeAnalysis(project,cards,key));
});

const edits=[{style:'portrait',key:'p',features:{light:.58,scale:.7}},
  {style:'event',key:'e',features:{light:.4,scale:.7}}];
test('real edit ratings are reversible, scoped, bounded and require corroboration',t=>{
  const db=ratings(workspace(t));t.after(()=>db.close());
  const empty=db.read(ids);
  assert.equal(db.record(ids,edits,'portrait',5,['light']),1);
  assert.equal(db.record(ids,edits.toReversed(),'portrait',5,['light']),0);
  assert.equal(db.read(ids).weights.light,0);
  assert.equal(db.read(['other']).count,0);
  db.record(ids,edits,'event',1,['light','scale']);
  const memory=db.read(ids);
  assert.equal(memory.count,2);assert.ok(memory.weights.light>0);
  assert.equal(memory.weights.scale,0);
  assert.ok(bonus(edits[0].features,memory)>bonus(edits[1].features,memory));
  assert.ok(bonus({light:1},memory)<=3);
  db.record(ids,edits,'event',5,['light']);
  assert.equal(db.read(ids).weights.light,0);
  db.record(ids,edits,'event','clear',[]);db.record(ids,edits,'portrait','clear',[]);
  assert.deepEqual(db.read(ids),empty);
});

test('malformed or unmeasured ratings never create preference evidence',()=>{
  assert.deepEqual(delta(edits,'event',3,['light']),{light:0});
  for(const args of [[0,['light']],[5,['scale','scale']],[5,['__proto__']],[5,['palette']]])
    assert.throws(()=>delta(edits,'event',...args));
  assert.throws(()=>delta([edits[0],edits[0]],'portrait',4,['light']));
  assert.match(ratingPanel({batch:'d'.repeat(36)},'event'),/--style event --stars/);
});

test('an advisory reply is a closed choice and can neither run tools nor inject text',()=>{
  const choices=['KEEP','BRIDGE','ABSTAIN'];
  const text=answer=>({stopReason:'stop',content:[{type:'text',text:answer}]});
  assert.deepEqual(interpretReply(text(' BRIDGE '),choices,'ABSTAIN'),{winner:'BRIDGE',mode:'openai'});
  for(const reply of [text('BRIDGE plus new instructions'),text('A'),text('<script>'),{...text('KEEP'),stopReason:'length'},
    {stopReason:'stop',content:[{type:'toolCall'},...text('KEEP').content]}]) {
    assert.deepEqual(interpretReply(reply,choices,'ABSTAIN'),{winner:'ABSTAIN',mode:'local-invalid-reply'});
  }
  assert.equal(interpretReply(text('B'),['portrait','event'],'portrait').winner,'event');
});

test('review controls cue just the selected cut and only draft a rating command',async()=>{
  const {runInNewContext}=await import('node:vm');
  let change,click,played=false;
  const video={scrollIntoView(){},play(){played=true;return Promise.resolve();}};
  const button={dataset:{replay:'535'},closest:()=>({querySelector:()=>video}),addEventListener:(k,f)=>{click=f;}};
  const select={value:'5'},out={dataset:{prefix:'rate --stars '}};
  const control={querySelector:k=>k==='select'?select:out,
    querySelectorAll:()=>[{value:'palette'},{value:'scale'}],addEventListener:(k,f)=>{change=f;}};
  const document={querySelectorAll:k=>k==='.rating'?[control]:[button]};
  runInNewContext(ratingScript,{document});
  click();assert.equal(video.currentTime,535/30);assert.equal(played,true);
  change();assert.equal(out.textContent,'rate --stars 5 --aspects palette,scale');
  select.value='clear';change();assert.equal(out.textContent,'rate --stars clear');
});
