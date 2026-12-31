import { spawnSync } from 'node:child_process';
import cards from '../../apps/desktop/mac/Resources/model-cards.json' with {type:'json'};
import { requireThat } from '../agent/policy.mjs';

export function keyForViteCut(source) {
  if(source==='env') return process.env.OPENAI_API_KEY?.trim();
  requireThat(source==='keychain','choose_key_source');
  const found=spawnSync('/usr/bin/security',['find-generic-password','-s','com.midimily.vite-cut.openai',
    '-a','OpenAI API Key','-w'],{encoding:'utf8',timeout:60000,stdio:['ignore','pipe','ignore']});
  if(found.status===0) return found.stdout.trim();
}

// Listing an ID is only evidence of access. Require a compatible Pi chat
// adapter plus local Responses/image support, price agreement and no retirement.
export function supportedAccount(list,models,registry=cards) {
  const enabled=new Set(list.filter(x=>typeof x?.id==='string' && !x.shutdown_date).map(x=>x.id));
  return models.flatMap(m=>{
    const card=registry.find(c=>c.id===m.id);
    if (!enabled.has(m.id) || m.type!=='chat' || m.provider!=='openai' || m.api!=='openai-responses'
      || m.baseUrl!=='https://api.openai.com/v1' || !m.input.includes('image')
      || !card || card.deprecated || !card.endpoints.includes('responses')
      || !card.inputs.includes('image') || !card.outputs.includes('text')
      || !m.cost || m.cost.input!==card.inputPrice || m.cost.output!==card.outputPrice
      || m.cost.tiers?.some(t=>t.inputTokensAbove<m.contextWindow)) return [];
    return [{id:m.id,tools:true,images:true}];
  });
}

export async function listAccount(key,signal) {
  requireThat(/^sk-[!-~]+$/.test(key??''),'openai_key_unavailable');
  const endpoint=new URL('https://api.openai.com/v1/models');
  const list=[];
  for (let page=0;page<10;page++) {
    const timeout=AbortSignal.timeout(20000);
    const response=await fetch(endpoint,{headers:{Authorization:'Bearer '+key},redirect:'error',
      signal:signal?AbortSignal.any([signal,timeout]):timeout});
    requireThat(response.ok,'models_http_'+response.status);
    const body=await response.json();
    requireThat(Array.isArray(body.data),'invalid_account_inventory');
    list.push(...body.data);
    if (!body.has_more) return list;
    requireThat(typeof body.last_id==='string' && body.last_id.length>0,'invalid_account_page');
    endpoint.searchParams.set('after',body.last_id);
  }
  requireThat(false,'account_page_limit');
}
