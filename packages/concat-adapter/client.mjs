import { createHash } from 'node:crypto';
import { createReadStream, existsSync } from 'node:fs';
import { mkdir, readFile, realpath } from 'node:fs/promises';
import { delimiter, dirname, join, resolve } from 'node:path';
import host from '../../package.json' with { type: 'json' };
import lock from '../../upstreams.lock.json' with { type: 'json' };
import { verifyNative } from './native.mjs';

const concat = lock.sources.concat;
export const baseline = concat.observedMacProbe;

async function loadPi() {
  try {
    const marker = new URL('../../.local/pi/.vite-cut-commit', import.meta.url);
    if ((await readFile(marker, 'utf8')).trim() !== lock.sources.pi.commit) {
      throw new Error('Pi 构建与锁定提交不一致');
    }
    return await import('../../.local/pi/packages/mcp/dist/index.js');
  } catch (cause) {
    throw new Error(`无法加载隔离构建的 pi-mcp，请运行 npm run setup:pi。\n${cause.message}`, { cause });
  }
}

// Keep the observed Mac binary separate from our own build.
async function verifiedBinary() {
  if (`${process.platform}-${process.arch}` !== baseline.platform) {
    throw new Error(`当前开发探针只登记了 ${baseline.platform} 的 Concat 二进制。`);
  }
  const binary = await realpath(resolve(import.meta.dirname, '../..', concat.localHint, baseline.binaryHint));
  if (existsSync(join(dirname(binary), 'portable'))) {
    throw new Error('检测到 Concat portable 目录，无法隔离应用数据。');
  }
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(binary)) hash.update(chunk);
  const binarySha256 = hash.digest('hex');
  if (binarySha256 !== baseline.binarySha256) {
    throw new Error(`Concat 二进制 SHA-256 与开发基线不符，已拒绝启动。实际值为 ${binarySha256}`);
  }
  return { binary, binarySha256 };
}

/** Host only. Pass a dedicated project scratch directory and close in finally. */
export async function connectConcat({ root, engine = process.env.VITE_CUT_ENGINE ?? 'development' }) {
  if (!['native', 'development'].includes(engine)) throw new Error(`未知的媒体引擎 ${engine}`);
  const { McpClient, StdioTransport } = await loadPi();
  const { binary, binarySha256, version } = engine === 'native' ? verifyNative() : await verifiedBinary();
  await mkdir(root, { recursive: true });
  root = await realpath(root);
  if (root.includes(delimiter)) throw new Error('工作目录不能包含路径列表分隔符。');
  const home = join(root, '.home');
  const tmp = join(home, 'tmp');
  await mkdir(tmp, { recursive: true });
  if (await realpath(home) !== home || await realpath(tmp) !== tmp) throw new Error('拒绝链接到外部的工作目录');
  const env = { HOME: home, TMPDIR: tmp, CONCAT_MCP_ROOTS: root };
  if (process.platform === 'win32') {
    Object.assign(env, { USERPROFILE: home, APPDATA: home, LOCALAPPDATA: home, TEMP: tmp, TMP: tmp, SystemRoot: process.env.SystemRoot });
  }
  const transport = new StdioTransport({
    command: binary,
    args: baseline.args,
    cwd: root,
    inheritEnv: false,
    env,
  });
  const client = new McpClient({
    name: host.name,
    version: host.version,
    protocolVersion: baseline.protocol,
    requestTimeoutMs: 30_000,
  });
  try {
    await client.connect(transport);
  } catch (cause) {
    await transport.close();
    throw new Error(`Concat 启动失败，${cause.message}\n${transport.stderr.trim()}`, { cause });
  }
  return {
    root,
    engine,
    version,
    binarySha256,
    protocol: client.protocolVersion,
    listTools: () => client.listTools(),
    // Preserve content (including images), structuredContent and isError.
    call: (name, args = {}, options) => client.callTool(name, args, options),
    close: () => client.close(),
  };
}
