import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';
import lock from '../upstreams.lock.json' with { type: 'json' };
import { catalog } from './catalog.mjs';

const pi = lock.sources.pi;
const local = resolve(import.meta.dirname, '../.local');
const work = join(local, 'pi');
const marker = join(work, '.vite-cut-commit');
const { values } = parseArgs({ options: { pi: { type: 'string' }, offline: { type: 'boolean' }, agent: { type:'boolean' } } });
const source = values.pi ? resolve(values.pi) : resolve(import.meta.dirname, '..', pi.localHint);

function prepare() {
  mkdirSync(local, { recursive: true });
  if (lstatSync(local).isSymbolicLink()) throw new Error('拒绝通过 .local 符号链接写入');
  if (existsSync(work)) {
    if (lstatSync(work).isSymbolicLink() || !existsSync(marker) || readFileSync(marker, 'utf8').trim() !== pi.commit) {
      throw new Error('已有 .local/pi 与目标快照不符，请先将该目录移到别处。');
    }
    return;
  }
  const archive = join(local, `pi-${process.pid}.tar`);
  const git = (...args) => execFileSync('git', ['--no-optional-locks', '-C', source, ...args], { encoding: 'utf8' });
  if (git('rev-parse', pi.commit + '^{tree}').trim() !== pi.tree) throw new Error('Pi 源码树与锁文件不符');
  // Do not clone the developer's working tree, local hooks or ignored model data.
  git('archive', '--format=tar', '--output=' + archive, pi.commit);
  try {
    mkdirSync(work);
    execFileSync('tar', ['-xf', archive, '-C', work]);
    writeFileSync(marker, pi.commit + '\n', { flag: 'wx' });
  } finally {
    unlinkSync(archive);
  }
}

async function build() {
  const npm = process.env.npm_execpath;
  if (!npm) throw new Error('请通过 npm run setup:pi 执行');
  prepare();
  for (const [file, digest] of Object.entries({ ...pi.inputSha256, ...pi.noticeSha256 })) {
    const actual = createHash('sha256').update(readFileSync(join(work, file))).digest('hex');
    if (actual !== digest) throw new Error(`隔离副本文件与锁定输入不符 ${file}`);
  }
  const run = (...args) => execFileSync(process.execPath, [npm, ...args], { cwd: work, stdio: 'inherit' });
  // The root contains the locked TypeScript compiler. Roam is outside this build.
  const packages = ['schema', 'mcp', 'codemode'];
  const data = join(work, 'packages/ai/src/providers/data');
  if (values.agent || existsSync(join(work,'packages/agent/dist/index.js'))) {
    catalog(existsSync(data) ? 'verify' : 'restore');
    packages.push('telemetry','ai','agent');
  }
  run('ci', '--ignore-scripts', '--no-audit', '--no-fund', '--include-workspace-root',
      ...packages.map(pkg => '--workspace=packages/' + pkg), ...(values.offline ? ['--offline'] : []));
  for (const pkg of packages) run('run', pkg==='ai'?'build:offline':'build', '--workspace=packages/' + pkg);
  const { McpClient, StdioTransport } = await import(pathToFileURL(join(work, 'packages/mcp/dist/index.js')));
  if (!McpClient || !StdioTransport) throw new Error('缺少 Pi MCP 客户端或 stdio 传输模块');
  const { CodemodeSandbox } = await import(pathToFileURL(join(work, 'packages/codemode/dist/index.js')));
  if (!CodemodeSandbox) throw new Error('缺少 Pi Code Mode');
  if (packages.includes('agent')) {
    const ai=await import(pathToFileURL(join(work,'packages/ai/dist/index.js')));
    const agent=await import(pathToFileURL(join(work,'packages/agent/dist/index.js')));
    if (!ai.fauxProvider || !agent.runAgentLoop) throw new Error('缺少 Pi 智能体运行时');
  }
  console.log(`Pi ${packages.join('、')} 构建通过 · ${pi.commit}`);
}

build().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
