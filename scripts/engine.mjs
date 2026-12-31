import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { verifyNative } from '../packages/concat-adapter/native.mjs';

const [command, ...args] = process.argv.slice(2);
const commands = {
  probe: '../packages/concat-adapter/probe.mjs',
  replay: '../tests/e2e/replay.mjs',
  recovery: '../tests/e2e/recovery.mjs',
  reopen: '../tests/e2e/reopen.mjs',
  isolation: '../tests/e2e/isolation.mjs',
};
try {
  if (command === 'renderer' && args.length === 0) {
    execFileSync(verifyNative().binary, ['--probe-renderer'], { stdio: 'inherit', timeout: 30_000 });
  } else if (Object.hasOwn(commands, command)) {
    const script = fileURLToPath(new URL(commands[command], import.meta.url));
    execFileSync(process.execPath, [script, ...args], {
      stdio: 'inherit', env: { ...process.env, VITE_CUT_ENGINE: 'native' },
    });
  } else {
    throw new Error('npm run engine -- probe | renderer | recovery | isolation | reopen <目录名> | replay [--export]');
  }
} catch (error) {
  if (!error.status) console.error(error.message);
  process.exitCode = error.status || 1;
}
