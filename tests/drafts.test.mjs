import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { dialogue } from '../packages/drafts/contract.mjs';
import { reviewPage } from '../packages/drafts/review.mjs';
import { withDraft } from '../packages/drafts/store.mjs';
import { exportDraft } from '../packages/drafts/export.mjs';

test('project writers exclude other operations, release after failure and retain the last checkpoint',async()=>{
  const root=mkdtempSync(join(tmpdir(),'director-state-'));
  mkdirSync(join(root,'.vite-cut-index'));
  await assert.rejects(withDraft(root,async(state,save)=>{
    state.pending={id:'pending'};
    save();
    await assert.rejects(withDraft(root,()=>assert.fail('second writer')),/正在执行/);
    state.pending=null;
    throw new Error('interrupt');
  }),/interrupt/);
  await withDraft(root,state=>assert.deepEqual(state.pending,{id:'pending'}));
});

test('interrupted export cannot be resubmitted or polled on a different engine',async()=>{
  for (const state of ['starting','running','cancelling']) {
    await assert.rejects(exportDraft({root:tmpdir(),version:{exports:[{job:1,state}]}}),/导出结果未确认/);
  }
});

test('only audible portions intersecting a cut appear in the review, with conservative boundaries',()=>{
  const events=[[0,1000000],[900000,1010000],[1510000,1801000],[1900000,2300000],[2000000,2100000]]
    .map((sourceUs,i)=>({type:'dialogue',id:'d'+i,sourceUs}));
  const clip={timelineFrames:[180,210],sourceUs:[1000000,2000000]};
  const lines=dialogue({events},clip,['d2']);
  assert.deepEqual(lines.map(x=>[x.timelineFrames,x.required,x.clipped]),[
    [[180,181],false,true],[[195,205],true,false],[[207,210],false,true],
  ]);
  assert.deepEqual(lines[0].sourceUs,[1000000,1010000]);
});

test('local review treats model explanations as text and leaves private media paths out',()=>{
  const shot={reason:'</p><script>alert(1)</script>',assetId:'a',sourceUs:null,timelineFrames:[0,30],
    path:'/private/example',dialogue:[],evidenceId:'ev_test'};
  const page=reviewPage({timeline:{width:1080,height:1920,durationFrames:30},shots:[shot],
    changes:[{index:0}],lockedRanges:[],bgm:{...shot,sourceUs:[0,1000000],bgmGainDb:[[0,-8]]}});
  assert.doesNotMatch(page,/<script|\/private|<video/);
  assert.match(page,/&lt;script&gt;/);
});
