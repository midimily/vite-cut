import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream, existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { catalog } from './catalog.mjs';

const root = resolve(import.meta.dirname, '..');
const json = path => JSON.parse(readFileSync(path, 'utf8'));

async function sha256(path) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest('hex');
}

function git(cwd, ...args) {
  return execFileSync('git', ['--no-optional-locks', '-c', 'core.fsmonitor=false', ...args], {
    cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, GIT_NO_LAZY_FETCH: '1' },
  }).trim();
}

// Probe from vite-cut, never from a Rust checkout that can trigger a download.
function rustVersion(command, args, env = {}) {
  try {
    const text = execFileSync(command, args, {
      cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
      env: { ...process.env, ...env, RUSTUP_AUTO_INSTALL: '0' },
    });
    return text.match(/^rustc (\S+)/)?.[1] ?? null;
  } catch {
    return null;
  }
}

// Only the simple quoted fields used by the locked Concat manifests.
function tomlField(path, table, key) {
  let current;
  for (const line of readFileSync(path, 'utf8').split(/\r?\n/)) {
    if (line.startsWith('[')) current = line.trim();
    const field = line.match(/^(\w+)\s*=\s*"([^"]+)"/);
    if (current === `[${table}]` && field?.[1] === key) return field[2];
  }
  throw new Error(`${path} 缺少 [${table}] ${key}`);
}

export async function verifyUpstreams(options = {}) {
  const lock = options.lock ?? json(join(root, 'upstreams.lock.json'));
  if (lock.schemaVersion !== 1 || lock.project !== 'vite-cut') {
    throw new Error('不支持的 upstreams.lock.json 格式或项目');
  }
  const platform = `${process.platform}-${process.arch}`;
  const node = process.versions.node;
  const rustc = rustVersion('rustc', ['--version']);
  const sources = {};
  const errors = [];
  const warnings = [];
  function check(key, actual, expected) {
    if (actual !== expected) errors.push(`${key} 期望 ${expected}，实际 ${actual}`);
  }

  for (const item of lock.integrations ?? []) {
    const spec = lock.sources[item.source];
    if (!spec) {
      errors.push(`未登记上游 ${item.source}`);
      continue;
    }
    check(`${item.destination} 来源提交`, item.commit, spec.commit);
    for (const file of item.licenseFiles) {
      if (!spec.noticeSha256[file]) errors.push(`${item.source} 未登记声明摘要 ${file}`);
    }
  }

  for (const name of ['pi', 'concat']) {
    const spec = lock.sources[name];
    const directory = options[name] ? resolve(options[name]) : resolve(root, spec.localHint);
    const source = sources[name] = { directory };
    try {
      if (!existsSync(join(directory, '.git'))) throw new Error(`找不到 Git 工作区 ${directory}`);
      [source.commit, source.tree] = git(directory, 'rev-parse', 'HEAD', 'HEAD^{tree}').split(/\r?\n/);
      check(`${name}.commit`, source.commit, spec.commit);
      check(`${name}.tree`, source.tree, spec.tree);
      // Include changes staged in the index. Local untracked files are outside the snapshot.
      source.trackedClean = !git(directory, 'status', '--porcelain=v1', '--untracked-files=no');
      check(`${name}.trackedClean`, source.trackedClean, true);

      for (const group of ['inputSha256', 'noticeSha256']) {
        source[group] = {};
        for (const [file, expected] of Object.entries(spec[group])) {
          const digest = await sha256(join(directory, file)).catch(() => null);
          source[group][file] = digest;
          check(`${name}.${group} ${file}`, digest ?? '文件缺失或不可读', expected);
        }
      }

      if (name === 'pi') {
        source.components = {};
        const requirements = new Set();
        for (const [pkg, component] of Object.entries(spec.components)) {
          const manifest = json(join(directory, component.source, 'package.json'));
          const engine = manifest.engines?.node;
          source.components[pkg] = { version: manifest.version, node: engine };
          check(`${component.source} 包名`, manifest.name, pkg);
          check(`${pkg} 版本`, manifest.version, component.declaredVersion);
          check(`${pkg} engines.node`, engine, component.node);
          if (component.scope === 'candidate') requirements.add(component.node);
        }
        for (const requirement of requirements) {
          if (!/^>=\d+\.\d+\.\d+$/.test(requirement)) throw new Error(`未知 Node 版本条件 ${requirement}`);
          if (node.localeCompare(requirement.slice(2), 'en', { numeric: true }) < 0) {
            warnings.push(`Pi 候选包需要 Node ${requirement}，当前为 ${node}`);
          }
        }
        const { manifest, manifestSha256 } = spec.modelData;
        source.manifestSha256 = await sha256(join(directory, manifest)).catch(() => null);
        if (manifestSha256) check(manifest, source.manifestSha256, manifestSha256);
        else if (!options.lock && existsSync(join(root, '.local/catalog'))) {
          source.isolatedCatalog = catalog();
        } else if (!source.manifestSha256) warnings.push(`未找到 Pi 模型目录制品，离线回放可继续。模型构建前需在隔离副本恢复并核验 ${manifest}`);
        else warnings.push(`Pi 模型清单 ${manifest} 存在，尚未锁定摘要`);
      } else {
        source.workspaceVersion = tomlField(join(directory, 'src/Cargo.toml'), 'workspace.package', 'version');
        source.rustToolchain = tomlField(join(directory, 'src/rust-toolchain.toml'), 'toolchain', 'channel');
        check('concat.workspaceVersion', source.workspaceVersion, spec.workspaceVersion);
        check('concat.rustToolchain', source.rustToolchain, spec.rustToolchain);
        const rustup = join(root, '.local/toolchain');
        const env = existsSync(join(rustup, 'settings.toml')) ? { RUSTUP_HOME: rustup } : {};
        source.buildRust = rustVersion('rustup', ['run', spec.rustToolchain, 'rustc', '--version'], env);
        source.rustAvailable = source.buildRust === spec.rustToolchain;
        if (!source.rustAvailable) warnings.push(`未检测到 Concat 要求的 Rust ${spec.rustToolchain}`);

        const probe = spec.observedMacProbe;
        if (platform === probe?.platform) {
          source.binarySha256 = await sha256(join(directory, probe.binaryHint)).catch(() => null);
          if (source.binarySha256 !== probe.binarySha256) {
            warnings.push(`Concat 启动机测试程序 ${probe.binaryHint} 缺失、不可读或摘要已变，需重新联调`);
          }
        }
      }
    } catch (error) {
      errors.push(`${name} ${error.message}`);
    }
  }
  return { ok: !errors.length, platform, node, rustc, sources, errors, warnings };
}

function printSummary(report) {
  console.log(`${report.platform} · Node ${report.node} · 默认 Rust ${report.rustc ?? '不可用'} · 构建 Rust ${report.sources.concat?.buildRust ?? '不可用'}`);
  for (const [name, source] of Object.entries(report.sources)) {
    console.log(`${name}  ${source.directory}  ${source.commit ?? '无法核验'}`);
    if (source.commit) {
      const count = group => Object.keys(source[group] ?? {}).length;
      console.log(`  tree ${source.tree} · 输入 ${count('inputSha256')} 项 · 许可与声明 ${count('noticeSha256')} 项`);
      if (source.isolatedCatalog) console.log(`  已核验模型目录制品 · ${source.isolatedCatalog.providerCount} 个供应商文件`);
    }
  }
  for (const message of report.errors) console.error(`[失败] ${message}`);
  for (const message of report.warnings) console.warn(`[提示] ${message}`);
  console.log(`上游源码快照核验${report.ok ? '通过' : '失败'}，构建与联调需另行验证。`);
}

if (import.meta.main) {
  const { values } = parseArgs({
    options: { json: { type: 'boolean' }, pi: { type: 'string' }, concat: { type: 'string' } },
  });
  const report = await verifyUpstreams(values);
  if (values.json) console.log(JSON.stringify(report, null, 2));
  else printSummary(report);
  if (!report.ok) process.exitCode = 1;
}
