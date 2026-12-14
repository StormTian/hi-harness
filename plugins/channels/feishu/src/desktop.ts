import { execFile } from 'node:child_process';
import { dirname, join } from 'node:path';
import { ChannelError, type ChannelPreparationProgress } from '@hi-harness/contracts';
import { promisify } from 'node:util';
import { installPrivateDirectory, hashLocalFile, isLocalExecutableFile } from '@hi-harness/fs';
import type { ChannelDesktopSetup } from '@hi-harness/plugin-sdk';

const exec = promisify(execFile);
const windows = process.platform === 'win32';
const executable = windows ? 'lark-cli.exe' : 'lark-cli';
const version = '1.0.100';
const assets: Record<string, readonly [string, string]> = {
  'win32-x64': [
    'windows-amd64.zip',
    '93118ca1992b4e5f1a40c14301f6fbde703d5e9160a9113099e409b4bd1c1d8d',
  ],
  'win32-arm64': [
    'windows-arm64.zip',
    '69bdaad4925567165086109b2ee02352dc81dc6b90e994095b14638e5cb8709e',
  ],
  'darwin-arm64': [
    'darwin-arm64.tar.gz',
    'd068a27f608335016a8a7fb1b3cd1fccfb96bda92075a027e2bf1c4c23134e30',
  ],
  'darwin-x64': [
    'darwin-amd64.tar.gz',
    '7f5d442e5da3ae62b03a5b552880b651637b16b2eed91b588afaca6d72a6643a',
  ],
};

const installations = new Map<string, Promise<void>>();

export function managedCliPath(directory: string) {
  return join(directory, 'tools', 'feishu', version, executable);
}

export async function prepareFeishuCli(
  binary: string,
  signal: AbortSignal,
  report: (progress: ChannelPreparationProgress) => void,
) {
  const previous = installations.get(binary);
  const installation = (previous ?? Promise.resolve())
    .catch(() => {})
    .then(async () => {
      signal.throwIfAborted();
      if (await isLocalExecutableFile(binary)) return;
      try {
        const asset = assets[`${process.platform}-${process.arch}`];
        if (!asset || (windows && !process.env.SystemRoot))
          throw new ChannelError('cli_install_failed');
        const [suffix, sha256] = asset;
        const archive = `lark-cli-${version}-${suffix}`;
        const systemBin = windows ? join(process.env.SystemRoot!, 'System32') : '/usr/bin';
        await installPrivateDirectory(dirname(binary), async (target, scratch) => {
          const download = join(scratch, archive);
          report({ phase: 'downloading' });
          const transfer = exec(
            join(systemBin, windows ? 'curl.exe' : 'curl'),
            [
              '--fail',
              '--progress-bar',
              '--show-error',
              '--location',
              '--proto',
              '=https',
              '--proto-redir',
              '=https',
              '--max-time',
              '75',
              '--output',
              download,
              `https://github.com/larksuite/cli/releases/download/v${version}/${archive}`,
            ],
            { signal, windowsHide: true },
          );
          let line = '';
          transfer.child.stderr?.on('data', (chunk: Buffer) => {
            line += chunk.toString();
            const updates = line.split(/[\r\n]/);
            line = updates.pop() ?? '';
            for (const update of updates) {
              const match = update.match(/(\d+(?:\.\d+)?)%/);
              if (match) report({ phase: 'downloading', percent: Math.floor(Number(match[1])) });
            }
          });
          await transfer;
          report({ phase: 'installing' });
          if ((await hashLocalFile(download, 'sha256', 'hex')) !== sha256)
            throw new Error('feishu_cli_checksum_mismatch');
          await exec(
            join(systemBin, windows ? 'tar.exe' : 'tar'),
            ['-xf', download, '-C', target, executable, 'LICENSE'],
            {
              signal,
              timeout: 30_000,
              windowsHide: true,
            },
          );
          if (!(await isLocalExecutableFile(join(target, executable))))
            throw new Error('feishu_cli_missing');
          signal.throwIfAborted();
        });
      } catch {
        signal.throwIfAborted();
        throw new ChannelError('cli_install_failed');
      }
    });
  installations.set(binary, installation);
  try {
    await installation;
  } finally {
    if (installations.get(binary) === installation) installations.delete(binary);
  }
}

export const desktop: ChannelDesktopSetup = {
  async bundle() {},
  async prepare(_value, { directory }) {
    return { cliPath: managedCliPath(directory) };
  },
};
