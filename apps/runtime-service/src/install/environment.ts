import { spawn, type ChildProcess } from 'node:child_process';
import { join } from 'node:path';

export const npmMetadataTimeoutMs = 15_000;

/** Format arguments for the service host's POSIX shell or PowerShell. */
export function shellArgument(value: string) {
  return "'" + value.replaceAll("'", process.platform === 'win32' ? "''" : "'\\''") + "'";
}

/**
 * Windows batch launchers (.cmd/.bat) only run through cmd.exe. Quote the path as well,
 * so install locations with spaces such as "DeepSeek Harness" stay intact.
 */
export function windowsShimCommand(command: string) {
  if (process.platform !== 'win32' || !/\.(cmd|bat)$/i.test(command))
    return { command, shell: false };
  return { command: `"${command}"`, shell: true };
}

/**
 * Kill a Windows shell-wrapped command and its descendants. cmd.exe does not exit its
 * children when it is terminated, so a bare child.kill() would leave the real CLI running.
 * Resolves after taskkill exits so callers can wait for the tree to be gone before cleanup.
 */
export function killWindowsProcessTree(child: ChildProcess) {
  const pid = child.pid;
  const systemRoot = process.env.SystemRoot;
  if (process.platform !== 'win32' || !pid || !systemRoot) {
    child.kill();
    return Promise.resolve();
  }
  return new Promise<void>((resolve) => {
    const killer = spawn(
      join(systemRoot, 'System32', 'taskkill.exe'),
      ['/pid', String(pid), '/t', '/f'],
      { stdio: 'ignore', windowsHide: true },
    );
    const done = () => resolve();
    killer.once('error', () => {
      child.kill();
      done();
    });
    killer.once('exit', (code) => {
      if (code !== 0) child.kill();
      done();
    });
  });
}

// Installer lifecycle scripts get the OS, network and certificate settings they need.
export function installEnvironment(home: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (
      /^(path|pathext|systemroot|windir|comspec|tmpdir|temp|tmp|lang|lc_all|https?_proxy|all_proxy|no_proxy|ssl_cert_file|ssl_cert_dir|node_extra_ca_certs)$/i.test(
        key,
      )
    )
      env[key] = value;
  }
  env.HOME = home;
  if (process.platform === 'win32') {
    env.USERPROFILE = home;
    env.LOCALAPPDATA = home;
    env.APPDATA = home;
  }
  return env;
}
