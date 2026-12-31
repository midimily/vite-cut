import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { inspectModelCatalog } from '../packages/agent/catalog.mjs';

const hash = value => createHash('sha256').update(value).digest('hex');
function snapshot(t, edit = () => {}) {
  const root = mkdtempSync(join(tmpdir(), 'vite-cut-agent-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, '.local/catalog'), { recursive: true });
  mkdirSync(join(root, 'docs'));
  const text = { id: 'text', type: 'chat', provider: 'deepseek', api: 'completions', input: ['text'] };
  const shards = {
    openai: { responses: {
      'chat:vision': { ...text, id: 'vision', provider: 'openai', api: 'responses', input: ['text', 'image'] },
      'classifier:hidden': { type: 'classifier', input: ['image'] },
    } },
    deepseek: { completions: {
      'chat:text': text,
      'chat:other': { ...text, id: 'other', baseUrl: 'unused' },
      'chat:multimodal': { ...text, id: 'multimodal', input: ['text', 'image'] },
    } },
  };
  edit(shards);
  const generatedAt = '2026-01-01T00:00:00.000Z';
  const files = {};
  const names = {};
  for (const [provider, data] of Object.entries(shards)) {
    const name = provider + '.json';
    files[name] = JSON.stringify(data);
    names[name] = hash(files[name]);
  }
  files['.manifest.json'] = JSON.stringify({ schemaVersion: 6, generatedAt, files: names });
  const bytes = JSON.stringify(files, Object.keys(files).sort()) + '\n';
  const commit = 'a'.repeat(40);
  const metadata = {
    schemaVersion: 1, source: 'pi', commit, generatedAt,
    generator: 'npm run hydrate:model-data', sourceDefinitions: 'packages/ai/catalog/sources/index.ts',
    check: 'npm run check:model-data', providerCount: Object.keys(names).length,
    manifestSha256: hash(files['.manifest.json']), artifactSha256: hash(bytes),
  };
  const artifact = join(root, '.local/catalog', metadata.artifactSha256 + '.json');
  writeFileSync(join(root, 'upstreams.lock.json'), JSON.stringify({ sources: { pi: { commit } } }));
  writeFileSync(join(root, 'docs/model-catalog.json'), JSON.stringify(metadata));
  writeFileSync(artifact, bytes);
  return { root, artifact };
}

test('offline preflight separates chat input declarations and excludes other model types', t => {
  t.mock.method(globalThis, 'fetch', () => assert.fail('unexpected model request'));
  const { root } = snapshot(t);
  const report = inspectModelCatalog(root);
  assert.equal(report.mode, 'offline-catalog');
  assert.equal(report.liveTested, false);
  assert.equal(report.openai.chatCount, 1);
  assert.deepEqual(report.openai.groups[0].ids, ['vision']);
  assert.equal(report.deepseek.chatCount, 3);
  assert.equal(report.deepseek.imageCandidateCount, 1);
  assert.deepEqual(report.deepseek.groups, [
    { api: 'completions', input: ['text'], imageCandidate: false, ids: ['text', 'other'] },
    { api: 'completions', input: ['text', 'image'], imageCandidate: true, ids: ['multimodal'] },
  ]);
  assert.ok(!JSON.stringify(report).includes('unused'));
});

test('reject a modified artifact before inspecting its model fields', t => {
  const { root, artifact } = snapshot(t);
  writeFileSync(artifact, '{}');
  assert.throws(() => inspectModelCatalog(root), /摘要不匹配/);
});

test('missing or mislabelled declarations cannot be attributed to the wrong provider', t => {
  const missing = snapshot(t, shards => { delete shards.deepseek; });
  assert.throws(() => inspectModelCatalog(missing.root), /缺少 deepseek/);
  const invalid = snapshot(t, shards => { shards.openai.responses['chat:vision'].provider = 'other'; });
  assert.throws(() => inspectModelCatalog(invalid.root), /openai 聊天模型声明/);
});
