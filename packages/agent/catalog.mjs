import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { catalog } from '../../scripts/catalog.mjs';

function declarations(provider, files) {
  const file = files[`${provider}.json`];
  if (!file) throw new Error(`模型目录缺少 ${provider} 声明`);
  const groups = new Map();
  const ids = new Set();
  let imageCandidateCount = 0;
  for (const [api, entries] of Object.entries(JSON.parse(file))) {
    for (const [key, model] of Object.entries(entries)) {
      if (!key.startsWith('chat:') && model.type !== 'chat') continue;
      const { id, input } = model;
      if (model.type !== 'chat' || model.provider !== provider || !api || model.api !== api
        || typeof id !== 'string' || !id.trim() || key !== `chat:${id}` || ids.has(id)
        || !Array.isArray(input) || !input.length || !input.every(v => v === 'text' || v === 'image')) {
        throw new Error(`${provider} 聊天模型声明不完整或重复`);
      }
      ids.add(id);
      const imageCandidate = input.includes('image');
      if (imageCandidate) imageCandidateCount++;
      const group = JSON.stringify([api, input]);
      if (!groups.has(group)) groups.set(group, { api, input, imageCandidate, ids: [] });
      groups.get(group).ids.push(id);
    }
  }
  return { chatCount: ids.size, imageCandidateCount, groups: [...groups.values()] };
}

export function inspectModelCatalog(root = resolve(import.meta.dirname, '../..')) {
  const { artifactSha256, generatedAt } = catalog('verify', root);
  const bytes = readFileSync(join(root, '.local/catalog', artifactSha256 + '.json'));
  // Check the actual bytes used below, even if the file changed after verify.
  if (createHash('sha256').update(bytes).digest('hex') !== artifactSha256) {
    throw new Error('读取期间模型目录制品发生变化');
  }
  const files = JSON.parse(bytes);
  return {
    mode: 'offline-catalog', generatedAt, artifactSha256, liveTested: false,
    notice: '仅列出快照中的聊天模型声明。账号可用性、看图效果和工具调用均未实测。',
    openai: declarations('openai', files),
    deepseek: declarations('deepseek', files),
  };
}

if (import.meta.main) {
  try {
    console.log(JSON.stringify(inspectModelCatalog()));
  } catch (error) {
    console.error(error.code === 'ENOENT' ? '缺少本机目录制品或清单，请先用 npm run catalog 核验。' : error.message);
    process.exitCode = 1;
  }
}
