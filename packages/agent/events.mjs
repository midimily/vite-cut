import { requireThat } from './guard.mjs';

// Phase only has meaning inside a workflow and one occurrence. Different
// workflows may interleave. Explicit episode IDs separate repeated events.
const workflows={
  meal:[/备菜|备餐|切菜|准备食材|厨房.{0,8}烹饪/,/上菜|摆菜|摆放餐具|整理餐盘/,/碰杯|举杯|举着.{0,8}杯|干杯/],
  journey:[/收拾行李|打包行李/,/出发|启程|登机/,/途中|行驶中/,/抵达|到达目的地|下飞机/],
  race:[/检录|赛前热身/,/起跑|发令枪响/,/比赛进行中|赛道上奔跑/,/冲线|冲过终点/,/颁奖|领奖台/],
  show:[/布置舞台|搭建舞台|调音|彩排/,/开幕|开场致辞/,/正在表演|演奏中|正在演唱/,/谢幕|演出结束/],
  build:[/拆开包装|开箱|清点零件/,/组装中|正在组装|开始安装/,/组装完毕|组装完成|安装完成/,/成品展示|展示成品/],
};
const legacy={kitchen:0,table:1,raise:2};
const uncertain=/没有|并未|未见|未能|并非|不能确认|无法|不确定|可能|似乎|好像|还没|尚未|不是|准备要|即将|疑似|看不出/;
export function inferEvents(text,{stage,episode='default'}={}) {
  const facts=[];
  for(const [workflow,steps] of Object.entries(workflows)) {
    const found=new Set();
    for(const phrase of text.split(/[。，、；！？\n]/)) {
      if(uncertain.test(phrase)) continue;
      for(const [phase,re] of steps.entries()) if(re.test(phrase)) found.add(phase);
    }
    if(found.size===1) facts.push({workflow,phase:[...found][0],episode});
  }
  if(Object.hasOwn(legacy,stage) && !facts.some(f=>f.workflow==='meal') && !uncertain.test(text))
    facts.push({workflow:'meal',phase:legacy[stage],episode});
  return facts;
}

// A relation can also come from a user-specified prerequisite. Compute
// reachability over the whole pool, including candidates omitted in the cut.
export function relations(pool,links=[]) {
  const ids=new Set(pool.map(c=>c.assetId));
  requireThat(ids.size===pool.length && pool.length<=100,'duplicate_picture');
  const graph=new Map(pool.map(c=>[c.assetId,new Set()]));
  const edges=[];
  const connect=(from,to,rule)=>{
    requireThat(ids.has(from) && ids.has(to) && from!==to,'invalid_prerequisite');
    graph.get(from).add(to);
    edges.push({from,to,rule});
  };
  for(const [from,to] of links) connect(from,to,'explicit');
  for(const a of pool) for(const b of pool) {
    if(a===b) continue;
    const facts=c=>c.events??inferEvents('',c);
    for(const f of facts(a)) {
      if(facts(b).some(g=>g.workflow===f.workflow && g.episode===f.episode && f.phase<g.phase))
        connect(a.assetId,b.assetId,f.workflow);
    }
    if((a.episode??'default')===(b.episode??'default') &&
       ((a.stage==='call' && b.stage==='raise') || (a.stage==='kitchen' && b.stage==='call')))
      connect(a.assetId,b.assetId,'meal');
  }
  for(const k of ids) for(const from of ids) if(graph.get(from).has(k))
    for(const to of graph.get(k)) graph.get(from).add(to);
  requireThat(![...ids].some(id=>graph.get(id).has(id)),'event_cycle');
  return {edges,verify(cards) {
    const seen=new Set();
    let previous=-Infinity;
    for(const c of cards) {
      requireThat(ids.has(c.assetId),'unknown_picture');
      requireThat(!seen.has(c.assetId),'duplicate_picture');
      requireThat(Number.isSafeInteger(c.atMs),'missing_capture_clock');
      requireThat(c.atMs>=previous,'capture_reversal');
      requireThat(![...graph.get(c.assetId)].some(id=>seen.has(id)),'event_reversal');
      previous=c.atMs;
      seen.add(c.assetId);
    }
    return edges.filter(edge=>seen.has(edge.from) && seen.has(edge.to));
  }};
}
