import { homedir } from 'node:os';
import { isAbsolute, join, relative, sep } from 'node:path';
import { z } from 'zod';
import { readLocalConfigText, writePrivateTextFile } from '@hi-harness/fs';
import { createHarness } from '@hi-harness/harness-adapter';
import type { Workspace, WorkspaceThread } from '@hi-harness/harness-adapter';

export const codexArchiveIds = z.array(z.uuid());
const ledgerFile = (directory: string) => join(directory, 'codex-archived-by-hh.json');
async function readLedger(directory: string) {
  const stored = await readLocalConfigText(ledgerFile(directory), { optional: true });
  return new Set(stored === undefined ? [] : codexArchiveIds.parse(JSON.parse(stored)));
}
const writeLedger = (directory: string, ids: Set<string>) =>
  writePrivateTextFile(ledgerFile(directory), JSON.stringify([...ids]) + '\n');

function openHarness(directory: string, command: string) {
  if (!isAbsolute(command)) throw new Error('desktop_codex_missing');
  return createHarness('codex', {
    preserveNativeSession: true,
    command,
    commandArgs: ['--no-daemon'],
    cwd: join(directory, 'runtime-workspace'),
    env: { ...process.env, CODEX_HOME: join(homedir(), '.codex') },
  });
}

async function archivedThreads(workspace: Workspace, archived: boolean) {
  const threads: WorkspaceThread[] = [];
  const cursors = new Set<string>();
  let cursor: string | undefined;
  do {
    const page = await workspace.threads({ archived, cursor, limit: 100 });
    threads.push(...page.items);
    cursor = page.nextCursor;
    if (cursor && cursors.has(cursor)) throw new Error('Native thread list cursor did not advance');
    if (cursor) cursors.add(cursor);
  } while (cursor);
  return threads;
}
function canHide(thread: WorkspaceThread, directory: string) {
  if (!['idle', 'notLoaded', 'systemError'].includes(thread.status.type)) return false;
  if (thread.threadSource === 'hh') return true;
  if (thread.originator !== 'harness-adapter' && thread.originator !== 'hh') return false;
  const [root, child, leaf] = relative(directory, thread.cwd).split(sep);
  return (
    root === 'runtime-workspace' ||
    (root === 'workspaces' && Boolean(child) && leaf === 'main') ||
    (root === 'data' && child === 'goals' && Boolean(leaf))
  );
}

export async function hideOldCodexThreads(
  directory: string,
  command: string,
  confirmed?: string[],
) {
  const harness = openHarness(directory, command);
  try {
    const workspace = await harness.workspace();
    const eligible = new Set(
      (await archivedThreads(workspace, false))
        .filter((thread) => canHide(thread, directory))
        .map(({ id }) => id),
    );
    if (confirmed === undefined) return { ids: [...eligible] };
    const ledger = await readLedger(directory);
    let archived = 0;
    for (const id of new Set(confirmed)) {
      if (!eligible.has(id)) continue;
      // Keep the intent durable so a lost response can be reconciled against archived history.
      ledger.add(id);
      await writeLedger(directory, ledger);
      try {
        await workspace.archiveThread(id);
      } catch {
        return { archived, unconfirmed: confirmed.length - archived };
      }
      archived++;
    }
    return { archived, unconfirmed: confirmed.length - archived };
  } finally {
    await harness.dispose();
  }
}

export async function restoreOldCodexThreads(directory: string, command: () => Promise<string>) {
  const ledger = await readLedger(directory);
  if (!ledger.size) return { restored: 0, remaining: 0 };
  const harness = openHarness(directory, await command());
  try {
    const workspace = await harness.workspace();
    const archived = new Set((await archivedThreads(workspace, true)).map(({ id }) => id));
    // Some entries may already have been restored in Codex, or never archived after a lost reply.
    for (const id of ledger) if (!archived.has(id)) ledger.delete(id);
    await writeLedger(directory, ledger);
    let restored = 0;
    for (const id of ledger) {
      try {
        await workspace.unarchiveThread(id);
      } catch {
        return { restored, remaining: ledger.size };
      }
      ledger.delete(id);
      await writeLedger(directory, ledger);
      restored++;
    }
    return { restored, remaining: 0 };
  } finally {
    await harness.dispose();
  }
}
