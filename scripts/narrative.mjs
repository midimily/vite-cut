import { parseArgs } from 'node:util';
import { planNarratives,renderBatch,consult } from '../packages/narrative/director.mjs';
import { choose,rate } from '../packages/narrative/selection.mjs';
import { Halt } from '../packages/agent/guard.mjs';

const str={type:'string'};
const {values,positionals:[operation]}=parseArgs({allowPositionals:true,
  options:{project:str,batch:str,approve:str,confirm:str,style:str,stars:str,aspects:str}});
const abort=new AbortController();
process.once('SIGINT',()=>abort.abort());
const opts={...values,signal:abort.signal,onStep:step=>console.error(JSON.stringify(step))};
try {
  const commands={plan:planNarratives,craft:opts=>planNarratives({...opts,routes:true,craft:true}),routes:opts=>planNarratives({...opts,routes:true}),render:renderBatch,choose,rate,consult};
  if(!opts.project || !Object.hasOwn(commands,operation)) throw new Halt('expected_plan_render_choose_and_project');
  const out=await commands[operation](opts);
  console.log(JSON.stringify(out,null,2));
} catch(e) {
  console.error(e instanceof Halt?e.code:e.name==='AssertionError'?e.message.slice(0,200):
    'narrative_failed '+(e.code??e.name));
  process.exitCode=1;
}
