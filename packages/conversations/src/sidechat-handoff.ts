import { stripVTControlCharacters } from 'node:util';
import {
  ApplicationError,
  type ConversationView,
  type MessageView,
  type RequestContext,
} from '@hi-harness/contracts';
import { writeReadOnlySnapshot } from '@hi-harness/fs';
import { createPromptService } from '@hi-harness/prompts';
import type { StorageService } from '@hi-harness/storage';
import { readTranscript } from './session-transcript.js';
import { requireSidechatOwner } from './sidechat-fork.js';

const MAX_HANDOFF_INLINE_CHARS = 36_000;
const MAX_SNAPSHOT_CHARS = 1_000_000;

function clean(text: string) {
  return stripVTControlCharacters(
    text.replace(/(?:\x1b\]|\x9d)[\s\S]*?(?:\x07|\x1b\\|\x9c|$)/g, ''),
  )
    .replace(/\r\n?/g, '\n')
    .replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, '')
    .replace(/\n(?:[ \t]*\n){2,}/g, '\n\n')
    .trim();
}

function tail(text: string, limit: number) {
  if (text.length <= limit) return text;
  const start = text.length - limit;
  return text.slice(start + (/[\uDC00-\uDFFF]/.test(text[start]!) ? 1 : 0));
}

function fence(text: string) {
  let size = 3;
  for (const match of text.matchAll(/`+/g)) size = Math.max(size, match[0].length + 1);
  const marker = '`'.repeat(size);
  return marker + 'text\n' + text + '\n' + marker;
}

function line(text: string) {
  return clean(text).replace(/\s+/g, ' ');
}

export async function sidechatHandoff(
  storage: StorageService,
  context: RequestContext,
  conversation: ConversationView,
  triggerId: string,
  source: { profileId: string; kind: string | undefined },
  directory?: string,
) {
  const { conversationId } = conversation;
  const parts: string[] = [];
  const latest: Partial<Record<'user' | 'assistant', string>> = {};
  let length = 0;
  let omitted = false;
  function include(m: MessageView): m is MessageView & { role: 'user' | 'assistant' } {
    return (
      m.role !== 'system' &&
      !m.origin &&
      !m.transcriptOnly &&
      !m.userInputRequest &&
      !m.userInputReply &&
      !m.cardResponse &&
      (!m.steering || m.steering.receipt.status === 'accepted')
    );
  }
  function add(role: 'user' | 'assistant', text: string) {
    const body = clean(text);
    if (!body) return;
    latest[role] ??= line(body.slice(0, 401))
      .slice(0, 400)
      .replace(/[\uD800-\uDBFF]$/, '');
    const turn = (role === 'user' ? 'User: ' : 'Assistant: ') + body;
    const remaining = MAX_SNAPSHOT_CHARS - length - (parts.length ? 2 : 0);
    if (turn.length > remaining) {
      if (remaining > 0) parts.push(tail(turn, remaining));
      omitted = true;
      return;
    }
    parts.push(turn);
    length = MAX_SNAPSHOT_CHARS - remaining + turn.length;
  }
  await storage.transaction(context, async (tx) => {
    await requireSidechatOwner(tx, context, { conversationId });
    const [trigger] = await tx.conversationRows<MessageView>({
      kind: 'messages',
      conversationId,
      messageId: triggerId,
      limit: 1,
    });
    if (!trigger) throw new ApplicationError('conflict', 'Missing side chat trigger');
    let throughSeq = trigger.value.seq - 1;
    while (throughSeq > 0) {
      const rows = await tx.conversationRows<MessageView>({
        kind: 'messages',
        conversationId,
        throughSeq,
        latest: true,
        limit: 128,
      });
      if (!rows.length) break;
      throughSeq = rows[0]!.value.seq - 1;
      for (const { value: m } of rows.reverse()) {
        if (include(m)) add(m.role, m.displayText ?? m.text);
        if (omitted) return;
      }
    }
  });
  // A locally indexed session can have a saved prefix in another conversation.
  // Never read raw provider echoes, which can contain compiled instructions.
  const root = conversation.historySession;
  let nativeOnly = false;
  if (root?.nativeSessionId && !root.localTranscript && !omitted) {
    let cursor: string | undefined;
    do {
      const page = await readTranscript(storage, context, root.profileId, root.nativeSessionId, {
        sidechatId: conversationId,
        include,
        ...(cursor && { cursor }),
      });
      if (!page || page.external) {
        nativeOnly = true;
        break;
      }
      for (const m of page.messages.reverse()) {
        add(m.role, m.text);
        if (omitted) break;
      }
      cursor = page.nextCursor;
    } while (cursor && !omitted);
  }
  const saved = parts.reverse().join('\n\n');
  const inline = tail(saved, MAX_HANDOFF_INLINE_CHARS);
  let snapshot = '';
  if (omitted || inline.length < saved.length) {
    if (!directory)
      throw new ApplicationError('unavailable', 'Side chat snapshot directory unavailable');
    const path = await writeReadOnlySnapshot(directory, saved);
    snapshot = [
      '',
      'Saved chat snapshot (' + (omitted ? 'bounded excerpt' : 'complete') + ')',
      fence(path),
      'Read the snapshot file at this path if needed to recover details omitted above.',
      'Do not modify or delete the snapshot file.',
      '',
    ].join('\n');
  }
  const cwd = conversation.historySession?.cwd;
  const rendered = await createPromptService().render({
    id: 'conversation.sidechat-handoff',
    version: '1.0.0',
    variables: {
      source: [
        'Original runtime: ' +
          line(source.profileId) +
          (source.kind ? '/' + line(source.kind) : ''),
        conversation.title && 'Session: ' + line(conversation.title),
        cwd && 'Original working directory: ' + line(cwd),
        nativeOnly &&
          'Only locally saved messages are included. Earlier provider-only history is unavailable.',
      ]
        .filter(Boolean)
        .join('\n'),
      transcript: fence(inline),
      snapshot,
      status: [
        latest.user && 'Last user prompt: ' + latest.user,
        latest.assistant && 'Last assistant update: ' + latest.assistant,
      ]
        .filter(Boolean)
        .join('\n'),
    },
  });
  return rendered.text.trim();
}
