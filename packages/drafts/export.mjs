import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync,linkSync,lstatSync,unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { digest } from '../../scripts/whisper.mjs';
import { readBack,session } from './engine.mjs';

export async function exportDraft({root,version,save,verify,signal,onJob}) {
  const output=join(root,'output.mp4');
  version.exports??=[];
  let task=version.exports.at(-1);
  const publish=async()=>{
    if (!existsSync(output)) {
      assert.equal(task.state,'ready','已导出的文件被移走，未重新导出');
      const source=join(root,task.id+'.mp4');
      assert.ok(lstatSync(source).isFile() && await digest(source)===task.digest,'待发布成片有变化');
      linkSync(source,output); // atomic, never replace an existing file
      unlinkSync(source);
    }
    assert.ok(lstatSync(output).isFile() && await digest(output)===task.digest,'已导出的文件有变化');
    task.state='done';
    save();
    return {...task,output};
  };
  if (['ready','done'].includes(task?.state)) return publish();
  // Concat jobs belong to their original stdio process. Never query a reused
  // numeric ID on a different engine or restart an unacknowledged export.
  assert.ok(!task || task.state==='cancelled','上次导出结果未确认，保留原任务和临时文件');
  assert.ok(!existsSync(output),'已有成片，拒绝覆盖');
  return session(root,null,async({call})=>{
    await readBack(call,version);
    signal?.throwIfAborted();
    task={id:randomUUID(),state:'starting'};
    version.exports.push(task);
    save();
    const temp=join(root,task.id+'.mp4');
    const {job}=await call('export_start',{output:temp,codec:'h264'});
    assert.ok(job,'缺少导出任务 ID');
    Object.assign(task,{job,state:'running'});
    save();
    onJob?.(job);
    const deadline=Date.now()+600000;
    while (Date.now()<deadline) {
      if (signal?.aborted && task.state==='running') {
        task.state='cancelling';
        save();
        await call('export_cancel',{job});
      }
      const status=await call('export_status',{job});
      if (status.state==='cancelled') {
        task.state='cancelled';
        save();
        return {...task};
      }
      if (status.state==='done') {
        await verify();
        assert.ok(lstatSync(temp).isFile() && lstatSync(temp).size>0);
        task.digest=await digest(temp);
        task.state='ready';
        save();
        return publish();
      }
      assert.equal(status.state,'running','导出异常，已保留任务记录');
      await delay(250);
    }
    throw new Error('导出超时，未重复启动');
  });
}
