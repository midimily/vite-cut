import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { baseline, connectConcat } from './client.mjs';

// Check what the replay host consumes. New unrelated tools may change the
// diagnostic fingerprint without making a previously valid replay unsafe.
export const replayInputs = {
  concat_version: [],
  project_create: ['location', 'name', 'video'],
  project_open: ['path'],
  project_get: ['path'],
  media_import: ['path', 'file'],
  edit_apply: ['path', 'command'],
  edit_undo: ['path'],
  edit_redo: ['path'],
  timeline_read: ['path'],
  preview_frame: ['path', 'time', 'width', 'height'],
  project_save: ['path'],
  project_close: ['path', 'save'],
  export_start: ['path', 'output', 'codec'],
  export_status: ['job'],
  export_cancel: ['job'],
};

const replayEdits = {
  batch: ['commands'],
  addClip: ['mediaId', 'trackId', 'start'],
  trimClip: ['clipId', 'edge', 'delta'],
  moveClips: ['moves'],
  setClipKey: ['clipId', 'property', 'at', 'value'],
  updateClip: ['clipId', 'patch'],
};

function sortedKeys(value) {
  if (Array.isArray(value)) return value.map(sortedKeys);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.keys(value).sort().map(key => [key, sortedKeys(value[key])]));
}

export function schemaDigest(tools) {
  const records = tools.map(({ name, inputSchema, outputSchema = null }) => ({ name, inputSchema, outputSchema }));
  records.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
  return createHash('sha256').update(JSON.stringify(sortedKeys(records))).digest('hex');
}

function checkInputs(tools) {
  const schemas = new Map(tools.map(tool => [tool.name, tool.inputSchema]));
  const issues = [];
  function check(name, schema, inputs) {
    if (schema?.type !== 'object') {
      issues.push(`${name} 缺少工具或输入结构`);
      return;
    }
    for (const key of inputs) {
      if (!Object.hasOwn(schema.properties ?? {}, key)) issues.push(`${name} 缺少参数 ${key}`);
    }
    for (const key of schema.required ?? []) {
      if (!inputs.includes(key)) issues.push(`${name} 新增必填参数 ${key}`);
    }
  }
  for (const [name, inputs] of Object.entries(replayInputs)) check(name, schemas.get(name), inputs);
  const video = schemas.get('project_create')?.properties?.video;
  check('project_create.video', video?.anyOf?.find(v => v.type === 'object') ?? video,
    ['width', 'height', 'rateNum', 'rateDen']);
  const apply = schemas.get('edit_apply');
  const commands = apply?.properties?.command?.oneOf ?? apply?.$defs?.Command?.oneOf ?? [];
  for (const [op, inputs] of Object.entries(replayEdits)) {
    const variant = commands.find(command => command.properties?.op?.const === op);
    check(`edit_apply.${op}`, variant, ['op', ...inputs]);
  }
  if (issues.length) throw new Error(issues.join('\n'));
}

/** Read-only preflight. Abort before a project is opened if isolation failed. */
export async function probe(client) {
  const reply = await client.call('concat_version');
  if (reply.isError || !reply.structuredContent) {
    throw new Error(`concat_version 失败，${reply.structuredContent?.error?.message ?? '缺少结构化版本信息'}`);
  }
  const { concat: version, apiVersion, mcp, dirs, capabilities } = reply.structuredContent;
  const metadata = { version, apiVersion, mode: mcp?.mode, protocol: client.protocol };
  for (const [key, value] of Object.entries(metadata)) {
    if (value !== baseline[key]) throw new Error(`Concat ${key} 预期 ${baseline[key]}，实际 ${value}`);
  }
  const { writesUnder } = mcp;
  // Rust canonicalize() uses extended-length paths for Windows drives.
  const normalize = path => process.platform === 'win32' ? path.replace(/^\\\\\?\\([a-z]:)/i, '$1').toLowerCase() : path;
  const root = normalize(client.root);
  if (!Array.isArray(writesUnder) || writesUnder.length !== 1 || normalize(writesUnder[0]) !== root ||
      ![dirs?.config, dirs?.data].every(dir => dir && normalize(resolve(dir)).startsWith(root + sep))) {
    throw new Error('Concat 写入范围或数据目录未隔离。');
  }
  if (client.engine === 'native' && (
    !['vite-cut-engine', 'export-worker'].every(key => capabilities?.includes(key)) ||
    !['config', 'data'].every(key => normalize(dirs[key]) === join(root, '.vite-cut', key))
  )) throw new Error('自有引擎缺少导出 Worker 或独立数据目录');
  const tools = await client.listTools();
  checkInputs(tools);
  const toolSchemasSha256 = schemaDigest(tools);
  return {
    ...metadata,
    engine: client.engine,
    engineVersion: client.version,
    binarySha256: client.binarySha256,
    capabilities, dirs, writesUnder,
    toolCount: tools.length,
    toolsWithOutputSchema: tools.filter(tool => tool.outputSchema != null).length,
    toolSchemasSha256,
    schemaMatches: toolSchemasSha256 === baseline.toolSchemasSha256,
  };
}

async function main() {
  const root = await mkdtemp(join(tmpdir(), 'vite-cut-probe-'));
  try {
    const client = await connectConcat({ root });
    try {
      const result = await probe(client);
      console.log(JSON.stringify(result, null, 2));
      if (!result.schemaMatches) console.error('工具结构摘要发生变化，请对照上游接口差异。');
    } finally {
      await client.close();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  main().catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
