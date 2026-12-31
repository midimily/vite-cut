import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { execFile,execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import { basename,dirname,join,resolve } from 'node:path';
import { copyFileSync,constants,mkdirSync,writeFileSync,renameSync } from 'node:fs';
import { connectConcat } from '../concat-adapter/client.mjs';
import { verifyNative } from '../concat-adapter/native.mjs';
import { unpack } from '../concat-adapter/replay.mjs';
import { fingerprintProject } from '../concat-adapter/recovery.mjs';
import { compileGainPoints } from '../edit-plan/index.mjs';
import { digest } from '../../scripts/whisper.mjs';
import { makeBed } from '../routes/sound.mjs';

const rate=705600000;
const ticks=rate/30;
export function macBuild() {
  const plist=resolve(import.meta.dirname,'../../apps/desktop/mac/Resources/Info.plist');
  const version=execFileSync('/usr/bin/plutil',['-extract','CFBundleShortVersionString','raw','-o','-',plist],
    {encoding:'utf8'}).trim();
  assert.match(version,/^\d+\.\d+\.\d+$/);
  return resolve(import.meta.dirname,'../../artifacts/mac',version);
}
const helper=()=>join(macBuild(),'vite-cut.app/Contents/MacOS/vite-cut-review');
const run=promisify(execFile);
const seconds=us=>us/1_000_000;
const positions=summary=>summary.timeline.clips.filter(c=>c.kind!=='audio').sort((a,b)=>a.start-b.start);
export const projectFile=root=>join(root,'draft/project.concat');
export const settingsFile=root=>join(root,'draft/concat.json');

export async function playback(root) {
  const {stdout}=await run(helper(),['inspect',root,verifyNative().binary],{timeout:90000});
  return JSON.parse(stdout);
}

export async function session(root,create,work) {
  const client=await connectConcat({root,engine:'native'});
  const path=join(root,'draft');
  const call=async (tool,args={})=>unpack(tool,await client.call(tool,{path,...args}));
  let opened=false;
  try {
    const project=create?unpack('project_create',await client.call('project_create',
      {location:root,name:'draft',video:{width:create.width,height:create.height,rateNum:30,rateDen:1}}))
      :await call('project_open');
    opened=true;
    return await work({call,client,project,path});
  } finally {
    try { if (opened) await call('project_close',{save:false}); }
    finally { await client.close(); }
  }
}

// replaceClipMedia keeps the content offset but shifts the source origin.
// Only the normal-speed linear time map is valid for director cuts.
export function sourceTicks(item) {
  const time=item.content?.media?.time;
  assert.ok(!time || (time.linear && time.linear.speed===undefined),'非原速线性时间映射');
  const ticks=(item.offset??0)+(time?.linear.src_in??0);
  assert.ok(Number.isSafeInteger(ticks) && ticks>=0,'源片时基不符');
  return ticks;
}

// Read exact ticks from project_get. The four-decimal MCP summary alone
// cannot detect a one-tick overlap or a changed gain automation curve.
export async function readBack(call,version) {
  const {plan,media}=version;
  const summary=await call('timeline_read');
  const doc=await call('project_get');
  const visuals=positions(summary);
  const beds=summary.timeline.clips.filter(c=>c.kind==='audio');
  assert.equal(visuals.length,plan.decisions.length);
  assert.equal(beds.length,1);
  assert.equal(new Set(visuals.map(c=>c.track)).size,1);
  assert.notEqual(visuals[0].track,beds[0].track);
  assert.deepEqual([summary.project.width,summary.project.height,summary.project.fps],
    [plan.timeline.width,plan.timeline.height,30]);
  const clips=[...visuals,beds[0]];
  for (const [i,c] of clips.entries()) {
    const ref=plan.decisions[i]??plan.bgm;
    const source=media[ref.assetId];
    const file=summary.media.find(m=>m.id===c.media);
    assert.ok(file && !file.placeholder && c.media===source.id && file.path===source.path,'引擎素材映射不符');
    assert.equal(c.kind,ref===plan.bgm?'audio':ref.sourceUs===null?'image':'video');
    const item=doc.project.items[c.id];
    assert.equal(item.start??0,ref.timelineFrames[0]*ticks);
    assert.equal(item.len,(ref.timelineFrames[1]-ref.timelineFrames[0])*ticks);
    assert.equal(c.speed??1,1);
    if (ref.sourceUs) {
      assert.ok(Math.abs(c.sourceStart-seconds(ref.sourceUs[0]))<0.000101,'源片入点不符');
      assert.ok(Math.abs(sourceTicks(item)/rate-seconds(ref.sourceUs[0]))<0.000002,'原片时间戳不符');
    }
    if (c.kind!=='image') assert.equal(!!c.muted,ref.keepSourceAudio===false);
  }
  const bed=doc.project.items[beds[0].id];
  const keys=bed.sound.volume.keys;
  const expected=compileGainPoints(plan);
  assert.equal(keys.length,expected.length);
  keys.forEach((k,i)=>{
    assert.ok(Math.abs(k.at-(bed.offset??0)-expected[i][0]*ticks)<=1,'增益关键帧位置不符');
    assert.ok(Math.abs(k.value-expected[i][1])<1e-6,'增益不符');
  });
  const snapshot=fingerprintProject(doc);
  if (version.snapshot) assert.deepEqual(snapshot,version.snapshot,'已保存工程和确认时的快照不符');
  return {snapshot,clips};
}

async function addMedia({call,root,version,sources,refs}) {
  for (const ref of refs) {
    const id=ref.assetId;
    if (Object.hasOwn(version.media,id)) continue;
    const source=sources.get(id);
    assert.ok(source,'原片未授权');
    let file=source.file;
    if(ref===version.plan.bgm && version.sound?.bridges.length) {
      file=makeBed(root,version.plan,version.sound,sources);
    } else if(source.prepared) {
      file=source.prepared.path;
      assert.equal(await digest(file),source.prepared.digest,'已审取景副本有变化');
    } else if (version.presentation && ref!==version.plan.bgm) {
      const framing=version.presentation.find(f=>f.assetId===id);
      assert.ok(framing && version.plan.timeline.width===1080 && version.plan.timeline.height===1920);
      const task=run(helper(),['portrait',root,file],{timeout:180000});
      task.child.stdin.on('error',()=>{});
      task.child.stdin.end(JSON.stringify(framing.keys));
      file=(await task).stdout.trimEnd();
      assert.equal(dirname(file),root);
    } else if (ref.sourceUs===null) {
      const result=await run(helper(),['prepare',root,file]);
      file=result.stdout.trimEnd();
    }
    const reply=await call('media_import',{file});
    const media=reply.media.find(m=>m.path===file);
    const kind=ref===version.plan.bgm?'audio':ref.sourceUs===null?'image':'video';
    assert.ok(media && media.kind===kind && !media.placeholder,'素材类型或路径不匹配');
    if (version.presentation && kind!=='audio')
      assert.deepEqual([media.width,media.height],[1080,1920],'取景副本画幅错误');
    Object.defineProperty(version.media,id,{enumerable:true,value:{id:media.id,path:file,original:source.file,
      digest:file===source.file?source.fingerprint:await digest(file)}});
  }
}

function stage(plan,project,media) {
  const {tracks,id}=project.timeline;
  const commands=[{op:'setTimelineLinkage',timelineId:id,on:false}];
  let cursor=0;
  for (const ref of [...plan.decisions,plan.bgm]) {
    const bed=ref===plan.bgm;
    const mediaId=media[ref.assetId].id;
    const asset=project.media.find(m=>m.id===mediaId);
    commands.push({op:'addClip',mediaId,trackId:tracks.at(bed?-1:-2).id,start:bed?0:cursor});
    // Leave room to extend a still beyond the editor's initial five seconds.
    cursor+=Math.ceil(Math.max(asset.duration??5,(ref.timelineFrames[1]-ref.timelineFrames[0])/30))+1;
  }
  return commands;
}

function assemble(plan,staged,doc) {
  const commands=[],moves=[];
  const clips=[...positions(staged),...staged.timeline.clips.filter(c=>c.kind==='audio')];
  for (const [i,ref] of [...plan.decisions,plan.bgm].entries()) {
    const clipId=clips[i].id;
    const [a,b]=ref.timelineFrames;
    const start=ref.sourceUs?Math.round(seconds(ref.sourceUs[0])*rate):0;
    const delta=start+(b-a)*ticks-doc.project.items[clipId].len;
    if (delta) commands.push({op:'trimClip',clipId,edge:'end',delta:delta/rate});
    if (start) commands.push({op:'trimClip',clipId,edge:'start',delta:start/rate});
    if (ref.sourceUs && ref.keepSourceAudio===false) commands.push({op:'updateClip',clipId,patch:{muted:true}});
    moves.push({clipId,start:a/30});
  }
  return [...commands,{op:'moveClips',moves}];
}

function replace(summary,version) {
  const commands=[],clips=positions(summary);
  for (const {index,after} of version.changes) {
    const clipId=clips[index].id;
    const m=summary.media.find(a=>a.id===version.media[after.assetId].id);
    const item={path:m.path,name:m.name??basename(m.path),kind:m.kind,duration:m.duration,
      hasAudio:!!m.hasAudio,width:m.width,height:m.height};
    commands.push({op:'replaceClipMedia',clipId,item,sourceStart:seconds(after.sourceUs?.[0]??0)},
      {op:'updateClip',clipId,patch:{name:item.name,muted:after.sourceUs!==null&&!after.keepSourceAudio}});
  }
  return commands;
}

export async function writeDraft({root,version,base,baseRoot,sources,save,verify,afterSave}) {
  mkdirSync(root,{mode:0o700});
  if (base) {
    mkdirSync(join(root,'draft'),{mode:0o700});
    copyFileSync(projectFile(baseRoot),projectFile(root),constants.COPYFILE_EXCL);
    copyFileSync(settingsFile(baseRoot),settingsFile(root),constants.COPYFILE_EXCL);
    version.media=structuredClone(base.media);
    // A changed crop must receive a fresh derivative even for the same
    // source ID. The parent keeps its original media mapping.
    if(version.presentation) {
      assert.equal(new Set(version.plan.decisions.map(c=>c.assetId)).size,version.plan.decisions.length);
      for(const change of version.changes) delete version.media[change.after.assetId];
    }
  }
  const {plan}=version;
  await session(root,base?null:plan.timeline,async ({call})=>{
    const operation=async (tool,args)=>{
      const op={id:randomUUID(),tool,state:'pending'};
      version.operations.push(op);
      save();
      const result=await call(tool,args);
      if (tool==='project_save') await afterSave?.(op.id);
      op.state='done';
      save();
      return result;
    };
    const batch=commands=>operation('edit_apply',{command:{op:'batch',commands}});
    if (base) await readBack(call,base);
    await addMedia({root,call,version,sources,refs:base?version.changes.map(c=>c.after):[...plan.decisions,plan.bgm]});
    const summary=await call('timeline_read');
    if (base) await batch(replace(summary,version));
    else {
      const staged=await batch(stage(plan,summary,version.media));
      await batch(assemble(plan,staged,await call('project_get')));
      // concat-api resolves share_at against the model BEFORE a batch. A
      // trim in that same batch would scale keys to the untrimmed duration.
      const clipId=staged.timeline.clips.find(c=>c.kind==='audio').id;
      const [a,b]=plan.bgm.timelineFrames;
      await batch(compileGainPoints(plan).map(([frame,value])=>
        ({op:'setClipKey',clipId,property:'volume',at:frame/(b-a),value})));
    }
    const {snapshot,clips}=await readBack(call,version);
    if (base) {
      const allowed=new Set(version.changes.map(c=>base.clips[c.index].id));
      assert.deepEqual(clips.map(c=>c.id),base.clips.map(c=>c.id),'局改改变了片段 ID');
      for (const [id,sha] of Object.entries(base.snapshot.items)) {
        if (!allowed.has(id)) assert.equal(snapshot.items[id],sha,'局改改变了其他片段');
      }
    }
    version.snapshot=snapshot;
    version.clips=clips;
    await verify();
    await operation('project_save');
  });
}

export async function previews(root,version) {
  return session(root,null,async ({client,path,call})=>{
    await readBack(call,version);
    const files=[];
    for (const [i,c] of version.plan.decisions.entries()) {
      const [start,end]=c.timelineFrames;
      const frame=Math.floor((start+end)/2);
      const scale=384/version.plan.timeline.height;
      const output=await client.call('preview_frame',{path,time:frame/30,
        width:Math.round(version.plan.timeline.width*scale),height:384});
      unpack('preview_frame',output);
      const image=output.content.find(x=>x.type==='image' && x.mimeType==='image/png');
      assert.ok(image,'缺少合成预览');
      const file='shot-'+(i+1)+'.png';
      const temp=join(root,randomUUID()+'.tmp');
      writeFileSync(temp,Buffer.from(image.data,'base64'),{flag:'wx',mode:0o600});
      renameSync(temp,join(root,file));
      files.push({file,frame});
    }
    return files;
  });
}
