import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { baseline } from '../packages/concat-adapter/client.mjs';
import { probe, replayInputs, schemaDigest } from '../packages/concat-adapter/probe.mjs';

test('MCP fingerprint sorts keys and tool names, preserves arrays and fills missing outputSchema', () => {
  const tools = [
    { name: 'b', inputSchema: { type: 'object' }, description: 'ignored' },
    { name: 'a', inputSchema: { required: ['z', 'a'], properties: { z: {}, a: {} } }, outputSchema: {} },
  ];
  const expected = [
    { inputSchema: { properties: { a: {}, z: {} }, required: ['z', 'a'] }, name: 'a', outputSchema: {} },
    { inputSchema: { type: 'object' }, name: 'b', outputSchema: null },
  ];
  const digest = createHash('sha256').update(JSON.stringify(expected)).digest('hex');
  assert.equal(schemaDigest(tools), digest);
  tools[1].inputSchema.required.reverse();
  assert.notEqual(schemaDigest(tools), digest);
});

function object(fields) {
  return { type: 'object', properties: Object.fromEntries(fields.map(key => [key, {}])) };
}

function fixture() {
  const root = resolve('scratch');
  const info = {
    concat: baseline.version, apiVersion: baseline.apiVersion,
    mcp: { mode: 'headless', writesUnder: [root] },
    dirs: { config: join(root, 'config'), data: join(root, 'data') },
    capabilities: ['events', 'mcp'],
  };
  const schemas = Object.fromEntries(Object.entries(replayInputs).map(([k, fields]) => [k, object(fields)]));
  schemas.project_create.properties.video = { anyOf: [object(['width', 'height', 'rateNum', 'rateDen'])] };
  const ops = [
    'batch commands', 'addClip mediaId trackId start', 'trimClip clipId edge delta', 'moveClips moves',
    'setClipKey clipId property at value', 'updateClip clipId patch',
  ];
  schemas.edit_apply.properties.command = { $ref: '#/$defs/Command' };
  schemas.edit_apply.$defs = {
    Command: { oneOf: ops.map(line => {
      const [op, ...fields] = line.split(' ');
      const variant = object(fields);
      variant.properties.op = { const: op };
      return variant;
    }) },
  };
  const client = {
    root, protocol: baseline.protocol,
    async call(name) {
      assert.equal(name, 'concat_version');
      return { structuredContent: info, isError: false };
    },
    async listTools() {
      return Object.entries(schemas).map(([name, inputSchema]) => ({ name, inputSchema }));
    },
  };
  return { client, schemas, info };
}

test('probe accepts a different tool count, reports fingerprint drift and returns capabilities', async () => {
  const { client, schemas } = fixture();
  const result = await probe(client);
  assert.equal(result.schemaMatches, false);
  assert.equal(result.toolCount, Object.keys(schemas).length);
  assert.deepEqual(result.capabilities, ['events', 'mcp']);
});

test('probe reports missing tools, arguments, edit commands and new requirements together', async () => {
  const { client, schemas } = fixture();
  delete schemas.export_cancel;
  delete schemas.media_import.properties.file;
  schemas.edit_apply.$defs.Command.oneOf.shift();
  schemas.project_open.required = ['path', 'session'];
  await assert.rejects(probe(client), error => {
    for (const issue of [/export_cancel/, /media_import .*file/, /edit_apply.batch/, /project_open .*session/]) {
      assert.match(error.message, issue);
    }
    return true;
  });
});

test('probe rejects protocol, API or mode drift and data outside the working directory', async () => {
  const { client, info } = fixture();
  await assert.rejects(probe({ ...client, protocol: 'unsupported' }), /protocol/);
  info.dirs.data = client.root + '-other';
  await assert.rejects(probe(client), /未隔离/);
  info.mcp.mode = 'window';
  await assert.rejects(probe(client), /mode/);
  info.apiVersion = '0.99';
  await assert.rejects(probe(client), /apiVersion/);
});

test('tool execution errors cannot pass as a valid version', async () => {
  const { client, info } = fixture();
  client.call = async () => ({ isError: true, structuredContent: info });
  await assert.rejects(probe(client), /concat_version/);
});

test('native host requires both a registered worker and product-specific directories', async () => {
  const { client, info } = fixture();
  client.engine = 'native';
  client.version = 'vite-cut-engine 0.1.0';
  info.capabilities.push('vite-cut-engine', 'export-worker');
  await assert.rejects(probe(client), /独立数据目录/);
  info.dirs = { config: join(client.root, '.vite-cut/config'), data: join(client.root, '.vite-cut/data') };
  const report = await probe(client);
  assert.equal(report.engine, 'native');
  assert.equal(report.engineVersion, client.version);
  info.capabilities.pop();
  await assert.rejects(probe(client), /Worker/);
});
