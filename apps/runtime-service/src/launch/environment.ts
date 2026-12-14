import { execFile } from 'node:child_process';
import { homedir } from 'node:os';
import { delimiter, isAbsolute } from 'node:path';
import { promisify } from 'node:util';
import { createLogger } from '@hi-harness/observability';
import { installEnvironment } from '../install/environment.js';

const exec = promisify(execFile);
async function shellDirectories(home: string) {
  const { stdout } = await exec('/bin/zsh', ['-lic', String.raw`builtin printf '\0%s\0' "$PATH"`], {
    cwd: home,
    env: installEnvironment(home),
    timeout: 10_000,
    killSignal: 'SIGKILL',
    maxBuffer: 65536,
  });
  // The startup and logout scripts may print on either side of the PATH.
  const [, path, end] = stdout.split('\0');
  if (!path || end === undefined) throw new Error('shell_path_missing');
  return path.split(delimiter).filter(isAbsolute);
}

// One lookup per Runtime process and OS user, even when several harnesses start together.
let cached: { home: string; directories: Promise<string[]> } | undefined;
export async function localHarnessEnvironment(env: NodeJS.ProcessEnv = process.env) {
  if (process.platform !== 'darwin') return env;
  const home = homedir();
  if (cached?.home !== home) cached = { home, directories: shellDirectories(home) };
  const lookup = cached;
  try {
    const directories = await lookup.directories;
    const existing = env.PATH ? env.PATH.split(delimiter) : [];
    const path = [...new Set([...existing, ...directories])].join(delimiter);
    return { ...env, PATH: path };
  } catch {
    if (cached === lookup) {
      cached = undefined;
      createLogger('runtime-native').warn('runtime.harness.shell_path_unavailable');
    }
    return env;
  }
}
