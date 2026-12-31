// Deterministic offline response fixture. Only supplies model outputs. Pi
// performs actual argument validation, tool dispatch and transcript updates.
export const lastResult=context=>{
  const msg=context.messages.findLast(m=>m.role==='toolResult');
  return msg && JSON.parse(msg.content[0].text);
};

export function calibration({context,purpose}) {
  if (purpose==='vision') throw new Error('演示不进行图片推理');
  const replies=context.messages.filter(m=>m.role==='toolResult');
  if (!replies.length) return {name:'search',args:{type:'dialogue',text:'一家人'}};
  const line=JSON.parse(replies[0].content[0].text).items[0];
  if (!line) return '缺少“一家人”这句对白，能提供有这句话的原声视频吗？';
  if (replies.length===1) return {name:'inspect',args:{id:line.id}};
  if (replies.length===2) return {name:'code',args:{source:`
    const sources=await tools.assets({});
    const bed=sources.find(a=>a.kind==='audio' && a.durationUs>=8000000);
    const photo=(await tools.search({type:'photo'})).items[0];
    if(!bed || !photo) return null;
    const audio=(await tools.search({type:'audio',assetId:bed.id})).items[0];
    return {photo,audio};
  `}};
  const picks=lastResult(context).result;
  if (!picks?.audio || !picks.photo) return '请补充照片和至少八秒的独立音轨。';
  const {photo,audio}=picks;
  return {name:'submit',args:{json:JSON.stringify({
    schemaVersion:2,baseRevision:0,timeline:{width:1080,height:1920,fpsNum:30,fpsDen:1,durationFrames:240},
    decisions:[
      {assetId:line.assetId,evidenceId:line.id,sourceUs:[0,6000000],timelineFrames:[0,180],
        reason:'保留整句一家人及前后停顿',keepSourceAudio:true},
      {assetId:photo.assetId,evidenceId:photo.id,sourceUs:null,timelineFrames:[180,240],
        reason:'在对白收尾后停留两秒',keepSourceAudio:false}],
    bgm:{assetId:audio.assetId,evidenceId:audio.id,sourceUs:[0,8000000],timelineFrames:[0,240],
      reason:'在说话前降低音量，结束后恢复',bgmGainDb:[[0,-8],[29,-20],[153,-20],[178,-8]]},
    lockedRanges:[[30,153]],
  })}};
}
