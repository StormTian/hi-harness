import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { dataScopeKey, type AttentionSnapshot, type RequestContext } from '@hi-harness/contracts';
import type { ConversationService } from '@hi-harness/conversations';
import { readOptionalTextFile, writePrivateTextFile } from '@hi-harness/fs';
import { createLogger } from '@hi-harness/observability';
import {
  updateAttention,
  renderAttention,
  needsOlderResults,
  type AttentionCheckpoint,
} from './attention.js';

const log = createLogger('notifications');

async function restore(path: string) {
  try {
    const text = await readOptionalTextFile(path);
    if (text === null) return;
    const state = JSON.parse(text) as AttentionCheckpoint;
    if (
      typeof state.cursor !== 'string' ||
      !Array.isArray(state.turns) ||
      !Array.isArray(state.conversations)
    )
      throw new Error('Invalid attention checkpoint');
    return renderAttention(state);
  } catch {
    log.warn('checkpoint.restore_failed', {});
    return undefined;
  }
}

/** The file is a disposable local projection. Native read/delivery receipts remain device-owned. */
export function createAttentionReader(conversations: ConversationService, directory: string) {
  const pending = new Map<string, Promise<AttentionSnapshot>>();
  async function refresh(context: RequestContext, path: string): Promise<AttentionSnapshot> {
    const previous = await restore(path);
    if (
      previous &&
      !previous.checkpoint.turns.some((t) => t.state === 'awaiting_approval') &&
      (await conversations.syncCursor(context)) === previous.checkpoint.cursor
    )
      return previous.snapshot;
    const { input, reset } = await conversations.attentionInput(context, previous?.checkpoint);
    let next = updateAttention(input, reset ? undefined : previous?.checkpoint);
    if (previous && !reset) {
      // A receding 20th result may admit a candidate outside the old window.
      if (next.lostTurnOrder || needsOlderResults(previous.snapshot, next.snapshot))
        next = updateAttention((await conversations.attentionInput(context)).input);
    }
    try {
      await writePrivateTextFile(path, JSON.stringify(next.checkpoint));
    } catch {
      log.warn('checkpoint.write_failed', {});
    }
    return next.snapshot;
  }
  return (context: RequestContext) => {
    const key = dataScopeKey(context.scope);
    const path = join(directory, createHash('sha256').update(key).digest('hex') + '.v1.json');
    const read = () => refresh(context, path);
    const result = (pending.get(key) ?? Promise.resolve()).then(read, read);
    pending.set(key, result);
    return result.finally(() => {
      if (pending.get(key) === result) pending.delete(key);
    });
  };
}
