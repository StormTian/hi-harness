import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { open, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import type { AcpSessionInfo, AcpDriverOptions } from '@hi-harness/harness-adapter/driver-acp';

export function dshHome(options: AcpDriverOptions) {
  const env = options.env ?? process.env;
  const home =
    env.DSH_HOME ||
    join((process.platform === 'win32' ? env.USERPROFILE : env.HOME) || homedir(), '.dsh');
  return resolve(options.cwd, home);
}

// DSH 0.2.2 can omit titles from ACP even when its local session projection contains one.
async function cachedSummary(root: string, session: AcpSessionInfo) {
  const id = session.sessionId;
  const key = createHash('sha256').update(id).digest('base64url');
  const records: [string, string, number][] = [
    ['session_projcache_archive_manager_v2', 'session_' + key, 2],
  ];
  if (/^[a-zA-Z0-9_-]{1,128}$/.test(id)) records.push(['session_projcache', id, 7]);

  for (const [store, name, version] of records) {
    const path = join(root, 'storages', store, 'sessions', name + '.json');
    try {
      if ((await realpath(path)) !== path) continue;
      const file = await open(
        path,
        constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
      );
      try {
        const stat = await file.stat();
        if (!stat.isFile() || !stat.size || stat.size > 1024 * 1024) continue;
        const bytes = Buffer.alloc(stat.size);
        let offset = 0;
        while (offset < bytes.length) {
          const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, offset);
          if (!bytesRead) break;
          offset += bytesRead;
        }
        if (offset !== bytes.length) continue;
        const saved = JSON.parse(bytes.toString('utf8'));
        const record = saved?.record;
        if (
          saved?.version !== version ||
          record?.identity?.cwd !== session.cwd ||
          (version === 2 && record.sessionId !== id)
        )
          continue;
        const title = record.rows?.title?.val;
        const lastPrompt = record.rows?.sessionListMetadata?.val?.lastPromptAt;
        if (typeof title !== 'string' || !title.trim()) continue;
        return {
          ...session,
          title: title.trim().slice(0, 2000),
          ...(!session.updatedAt &&
          Number.isSafeInteger(lastPrompt) &&
          Math.abs(lastPrompt) <= 8.64e15
            ? { updatedAt: new Date(lastPrompt).toISOString() }
            : {}),
        };
      } finally {
        await file.close();
      }
    } catch (error) {
      // The native cache is optional and can be replaced while the session is active.
      if (
        error instanceof SyntaxError ||
        ['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM', 'ELOOP'].includes(
          (error as NodeJS.ErrnoException).code ?? '',
        )
      )
        continue;
      throw error;
    }
  }
  return session;
}

export async function dshHistorySummaries(sessions: AcpSessionInfo[], options: AcpDriverOptions) {
  if (sessions.every((item) => item.title?.trim())) return sessions;
  let root: string;
  try {
    root = await realpath(dshHome(options));
  } catch (error) {
    if (
      ['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM'].includes((error as NodeJS.ErrnoException).code ?? '')
    )
      return sessions;
    throw error;
  }
  const result: AcpSessionInfo[] = [];
  for (let start = 0; start < sessions.length; start += 8) {
    result.push(
      ...(await Promise.all(
        sessions
          .slice(start, start + 8)
          .map((item) => (item.title?.trim() ? item : cachedSummary(root, item))),
      )),
    );
  }
  return result;
}
