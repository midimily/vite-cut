import { readFileSync } from 'node:fs';
import lock from '../../upstreams.lock.json' with {type:'json'};
import { isLine } from './continuity.mjs';
import { catalog } from '../../scripts/catalog.mjs';
import { Halt, bytes, requireThat, same, selectModel, text } from './policy.mjs';

export const commit=lock.sources.pi.commit;
const base=new URL('../../.local/pi/',import.meta.url);

export function runtime() {
  requireThat(readFileSync(new URL('.vite-cut-commit',base),'utf8').trim()===commit,'pi_snapshot_mismatch');
  return import('../../.local/pi/packages/ai/dist/index.js');
}

// Deliberately no env-key fallback or implicit provider switch. The trusted
// caller must supply both an account capability inventory and a fresh grant.
export async function models(request,connection,simulate) {
  const ai=await runtime();
  if (simulate) {
    requireThat(!connection && typeof simulate==='function','ambiguous_provider');
    const fake=ai.fauxProvider({api:'faux',models:[{id:'offline-simulation',input:['text','image']}]});
    return {
      provider:'faux',
      choose:()=>({model:fake.getModel(),reserve:0,reason:'离线模拟，无外部调用'}),
      async call(model,context,purpose,turn,signal) {
        fake.setResponses([async ctx=>{
          const answer=await simulate({context:ctx,purpose,turn});
          const content=typeof answer==='string'?answer:ai.fauxToolCall(answer.name,answer.args,{id:'step-'+turn});
          return ai.fauxAssistantMessage(content,{stopReason:typeof answer==='string'?'stop':'toolUse'});
        }]);
        return fake.provider.streamSimple(model,context,{signal}).result();
      },
    };
  }
  const {provider,apiKey,approval,account,custom={}}=connection??{};
  requireThat(['openai','deepseek'].includes(provider) && text(apiKey,8192)
    && (provider!=='openai'||apiKey.startsWith('sk-')),'model_unavailable');
  if (connection.fixtureFetch) requireThat(typeof connection.fixtureFetch==='function' &&
    apiKey==='sk-offline-fixture-only','invalid_fixture');
  requireThat(approval?.provider===provider && approval.projectId===request.projectId &&
    approval.text===true && same(approval.ids,request.ids) && same(approval.images??[],request.visionIds)
    && same(approval.fingerprints,request.fingerprints) && Number.isSafeInteger(approval.maxMicroUsd)
    && approval.maxMicroUsd>=request.limits.microUsd && request.limits.microUsd>0,'approval_required');
  requireThat(!request.visionIds.length || provider==='openai','provider_not_approved');
  if(request.acceptance) requireThat(provider==='openai' && request.mode==='economy'
    && same(approval.dialogue,request.keep) && request.keep.every(id=>request.visionIds.includes(id))
    && request.ids.every(id=>/^[vpa]\d{3}$/.test(id)),'approval_required');
  requireThat(!approval.cacheOnly || !!request.story,'invalid_cached_scope');
  if(request.story) {
    requireThat(request.acceptance && approval.cacheOnly===true && !request.previousPlan &&
      same(request.story.cards.map(c=>c.evidenceId),request.visionIds) &&
      same(request.story.cards.map(c=>c.assetId),request.ids.slice(0,-1)) &&
      request.story.cards.every(c=>isLine(c)===request.keep.includes(c.evidenceId)),
    'invalid_cached_scope');
  }
  const {artifactSha256}=catalog('verify');
  const impl=provider==='openai'
    ? (await import('../../.local/pi/packages/ai/dist/providers/openai.js')).openaiProvider()
    : (await import('../../.local/pi/packages/ai/dist/providers/deepseek.js')).deepseekProvider();
  // Verify that the provider runtime actually uses the checked catalogue.
  const src=readFileSync(new URL('packages/ai/src/providers/data/'+provider+'.json',base));
  const dist=readFileSync(new URL('packages/ai/dist/providers/data/'+provider+'.json',base));
  requireThat(src.equals(dist),'rebuild_pi');
  return {
    provider,artifactSha256,
    choose:(purpose,remaining)=>selectModel(impl.getModels(),{provider,account,mode:request.mode,
      customId:custom[purpose],purpose,remaining,outputTokens:request.limits.outputTokens}),
    async call(model,context,purpose,_turn,signal) {
      // Pi owns protocol conversion. Only the local dispatcher can retry.
      const options={apiKey,signal,timeoutMs:45000,maxRetries:0,maxTokens:request.limits.outputTokens,
        fetch:connection.fixtureFetch,cacheRetention:'none',disableContinuation:true,
        ...(request.mode==='professional' && model.reasoning?{reasoning:'high'}:{})};
      return impl.streamSimple(model,context,options).result();
    },
  };
}

export function checkReply(reply,model,offline) {
  if (!reply || reply.role!=='assistant' || !['stop','toolUse'].includes(reply.stopReason) ||
      !Array.isArray(reply.content) || bytes(reply)>96*1024) throw new Halt(offline?'simulation_error':'outcome_unknown');
  requireThat(reply.content.filter(c=>c.type==='toolCall').length<=6,offline?'batch_limit':'outcome_unknown');
  const u=reply.usage;
  const counts=[u?.input,u?.output,u?.cacheRead,u?.cacheWrite];
  requireThat(counts.every(v=>Number.isSafeInteger(v) && v>=0)
    && (offline || counts.some(n=>n>0)),'outcome_unknown');
  const rates=model.cost;
  const microUsd=offline?0:Math.ceil(u.input*rates.input+u.output*rates.output+
    u.cacheRead*rates.cacheRead+u.cacheWrite*rates.cacheWrite);
  return {input:u.input,output:u.output,cacheRead:u.cacheRead,cacheWrite:u.cacheWrite,microUsd};
}
