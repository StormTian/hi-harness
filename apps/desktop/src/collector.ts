import { spawn } from 'node:child_process';
import { join, resolve } from 'node:path';
import { writePrivateTextFile } from '@hi-harness/fs';

import type { NativeCollectorOptions } from './api.js';

export async function startNativeCollector(options: NativeCollectorOptions) {
  if (process.platform !== 'darwin' || !options.appPath.endsWith('.app'))
    throw new Error('signed_macos_app_required');
  const directory = resolve(options.dataDirectory);
  const configPath = join(directory, 'collector.json');
  const controlPath = join(directory, 'control');
  await writePrivateTextFile(controlPath, 'run');
  await writePrivateTextFile(
    configPath,
    JSON.stringify({
      url: options.url,
      token: options.token,
      ...(options.agentId ? { agentId: options.agentId } : {}),
      connectionId: options.connectionId,
      deviceId: options.deviceId,
      queuePath: join(directory, 'queue.sqlite'),
      statusPath: join(directory, 'status.json'),
      controlPath,
      verification: options.verification ?? false,
    }),
  );
  const child = spawn(
    '/usr/bin/open',
    [
      '-W',
      '-n',
      options.appPath,
      '--args',
      '--config',
      configPath,
      ...(options.selfTest ? ['--self-test'] : []),
      ...(options.showUI ? ['--ui'] : []),
    ],
    { stdio: 'ignore' },
  );
  const exited = new Promise<void>((resolve, reject) => {
    child.once('error', () => reject(new Error('collector_launch_failed')));
    child.once('exit', (code) =>
      code === 0 ? resolve() : reject(new Error('collector_launch_failed')),
    );
  });
  // Observe errors immediately; the caller may wait for completion later.
  void exited.catch(() => {});
  return {
    exited,
    async stop() {
      await writePrivateTextFile(controlPath, 'stop');
      await exited;
    },
  };
}
