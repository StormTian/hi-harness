import { isAbsolute } from 'node:path';
import { readLocalConfigText, updatePrivateTextFile } from '@hi-harness/fs';
import { transformWindowsSecret } from './dpapi.js';
import type { SecretStore } from './ports.js';

type Stored = string | { dpapi: string };
function decode(text: string | undefined, encrypted: boolean): Record<string, Stored> {
  if (text === undefined) return {};
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new Error('credential_file_invalid');
  }
  if (
    value === null ||
    typeof value !== 'object' ||
    Array.isArray(value) ||
    Object.values(value).some(
      (item) =>
        typeof item !== 'string' &&
        !(encrypted && item && typeof item.dpapi === 'string' && Object.keys(item).length === 1),
    )
  )
    throw new Error('credential_file_invalid');
  return value as Record<string, Stored>;
}

/** Plaintext credentials in an application-owned private file; apply scoped stores as usual. */
export function createFileSecretStore(file: string): SecretStore {
  return openStore(file);
}

// 托管 Windows worker 由宿主提供 DPAPI 程序；其它服务保留原有存储格式。
export function createRuntimeSecretStore(file: string): SecretStore {
  const helper = process.platform === 'win32' ? process.env.HH_WINDOWS_SECRET_HELPER : undefined;
  if (helper && !isAbsolute(helper)) throw new Error('invalid_windows_credential_helper');
  return openStore(file, helper);
}

function openStore(file: string, helper?: string): SecretStore {
  if (!isAbsolute(file)) throw new Error('credential_file_absolute_path_required');
  return {
    async read(key) {
      const values = decode(await readLocalConfigText(file, { optional: true }), Boolean(helper));
      if (!Object.hasOwn(values, key)) return null;
      const stored = values[key]!;
      if (typeof stored === 'string') return stored;
      return (
        await transformWindowsSecret(helper!, false, key, Buffer.from(stored.dpapi, 'base64'))
      ).toString('utf8');
    },
    async write(key, value) {
      const stored = helper
        ? {
            dpapi: (await transformWindowsSecret(helper, true, key, Buffer.from(value))).toString(
              'base64',
            ),
          }
        : value;
      await updatePrivateTextFile(
        file,
        (current) =>
          JSON.stringify({ ...decode(current, Boolean(helper)), [key]: stored }, null, 2) + '\n',
      );
    },
    async delete(key) {
      await updatePrivateTextFile(file, (current) => {
        const values = decode(current, Boolean(helper));
        delete values[key];
        return JSON.stringify(values, null, 2) + '\n';
      });
    },
  };
}
