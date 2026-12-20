import { createHash } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { ChannelError, EventSchema, type Event } from '@hi-harness/contracts';
import type { ChannelWorkerContext } from '@hi-harness/plugin-sdk';
import { z } from 'zod';
import type { MessagePriority, PriorityEntry } from './priority.js';

export const inaccessibleResource = Symbol('inaccessible Feishu resource');
const recoverableReads = new WeakSet<object>();
export function isRecoverableRead(error: unknown) {
  return typeof error === 'object' && error !== null && recoverableReads.has(error);
}

const numbers = z.record(z.string(), z.number().finite());
const labels = z.record(z.string(), z.string());
const lines = z.record(z.string(), z.string());
const cycleState = z.object({
  tortoise: z.string(),
  power: z.number().int().positive(),
  lam: z.number().int().nonnegative(),
});
const threadTask = z.object({
  thread: z.string().min(1),
  token: z.string().optional(),
  cycle: cycleState.optional(),
  refs: lines.default({}),
  seen: numbers.default({}),
});
const discovery = z.object({
  since: z.number().finite(),
  until: z.number().finite(),
  rootToken: z.string().optional(),
  rootCycle: cycleState.optional(),
  rootDone: z.boolean().default(false),
  threads: z.array(threadTask).default([]),
});
const threadRetry = z.object({
  thread: z.string().min(1),
  since: z.number().finite(),
  until: z.number().finite(),
  token: z.string().optional(),
  cycle: cycleState.optional(),
  refs: lines.default({}),
  seen: numbers.default({}),
});
const checkpointSchema = z
  .object({
    owner: z.string(),
    connectedAt: z.number().finite(),
    chats: numbers,
    rootCursors: numbers.optional(),
    people: labels.default({}),
    groups: labels.default({}),
    discoveries: z.record(z.string(), discovery).default({}),
    threadRetries: z.record(z.string(), z.array(threadRetry)).default({}),
    discoveryTurn: z.number().int().nonnegative().default(0),
    seen: z.record(z.string(), numbers).optional(),
    legacySeen: z.record(z.string(), numbers).default({}),
    topicSeen: z.record(z.string(), z.record(z.string(), numbers).default({})).default({}),
    buffers: z
      .record(z.string(), z.object({ deadline: z.number(), events: z.array(EventSchema) }))
      .default({}),
    pending: z.array(EventSchema).default([]),
    legacyThrough: z.number().optional(),
  })
  .transform((state) => {
    // Before resumable discovery a single map covered chat messages and replies.
    // Keep those IDs separate so live cleanup cannot discard them before catch-up.
    if (!state.rootCursors && state.seen) {
      state.legacySeen = state.seen;
      state.seen = {};
    }
    return { ...state, rootCursors: state.rootCursors ?? { ...state.chats } };
  });

export function messageLane(
  policy: MessagePriority,
  chat: string,
  sender: unknown,
  mentions: unknown,
  self: string,
) {
  function matches(entry: PriorityEntry) {
    if (entry.type === 'chat') return entry.id === chat;
    if (entry.type === 'person') return entry.id === sender;
    return Array.isArray(mentions) && mentions.includes(entry.id === 'mention-me' ? self : 'all');
  }
  if (policy.attention.some((entry) => entry.type === 'rule' && matches(entry))) return 'attention';
  if (policy.muted.some(matches)) return 'muted';
  return policy.attention.some(matches) ? 'attention' : 'normal';
}

function excerpt(text: string, limit: number) {
  if (text.length <= limit) return text;
  const tail = Math.floor(limit / 3);
  return text.slice(0, limit - tail) + '…（节选）…' + text.slice(-tail);
}

export function decisionPreview(body: string, context: string) {
  return body.length + context.length > 5000
    ? {
        decision_preview: {
          body: excerpt(body, 3500),
          ...(context ? { context: excerpt(context, 1500) } : {}),
        },
      }
    : {};
}

function combine(events: Event[]): Event {
  if (events.length === 1) return events[0]!;
  events.sort(
    (a, b) => a.timestamp.localeCompare(b.timestamp) || a.request_id.localeCompare(b.request_id),
  );
  const first = events[0]!;
  const source = first.client.detail.source_conversation as Record<string, Event['body']>;
  const header = '飞书' + (source.kind === 'direct' ? '单聊' : '群聊') + ' · ' + source.title;
  const body = [
    header,
    ...events.map(
      (event) =>
        '[' +
        event.timestamp +
        '] ' +
        String(event.body).slice(String(event.body).indexOf('\n') + 1),
    ),
  ].join('\n');
  const context = [
    ...new Set(
      events.flatMap((event) => (typeof event.context === 'string' ? [event.context] : [])),
    ),
  ].join('\n');
  const members = events.flatMap(
    (event) => (event.client.detail.source_conversation as { messages: Event['body'][] }).messages,
  );
  const digest = createHash('sha256')
    .update(JSON.stringify(events.map((e) => e.request_id)))
    .digest('hex');
  return {
    request_id: 'im:batch:' + digest,
    timestamp: events.at(-1)!.timestamp,
    client: {
      ...first.client,
      detail: {
        event_type: 'messages',
        source_conversation_id: first.client.detail.source_conversation_id!,
        source_conversation: { ...source, messages: members },
      },
    },
    body,
    ...(context ? { context } : {}),
    ...decisionPreview(body, context),
  };
}

export async function openImBatches(
  owner: string,
  self: string,
  connectedAt: number,
  run: ChannelWorkerContext,
) {
  const snapshot = checkpointSchema.nullable().parse(await run.request('checkpoint'));
  const restored = snapshot?.owner === owner ? snapshot : undefined;
  const checkpoint = restored ?? checkpointSchema.parse({ owner, connectedAt, chats: {} });
  // The old checkpoint only tracked time. An interrupted page may already have
  // published individual events: keep their original id through the upgrade.
  const migrating = restored !== undefined && restored.seen === undefined;
  if (migrating) checkpoint.legacyThrough = Date.now();
  const seen = (checkpoint.seen ??= {});
  function topicSeen(room: string, thread: string) {
    const topics = (checkpoint.topicSeen[room] ??= {});
    return (topics[thread] ??= {});
  }
  const save = () => run.commit({ checkpoint });
  if (!restored || migrating) await save();
  const policy = () => run.request('priority') as Promise<MessagePriority>;
  function lane(event: Event, rules: MessagePriority) {
    const detail = event.client.detail;
    return messageLane(
      rules,
      String(detail.source_conversation_id),
      detail.sender_id,
      detail.mentioned_user_ids,
      self,
    );
  }
  function freeze(room: string) {
    const events = checkpoint.buffers[room]!.events;
    if (events.length) {
      const boundary = checkpoint.legacyThrough ?? 0;
      const legacy = events.filter((event) => Date.parse(event.timestamp) <= boundary);
      const fresh = events.filter((event) => Date.parse(event.timestamp) > boundary);
      checkpoint.pending.push(...legacy);
      if (fresh.length) checkpoint.pending.push(combine(fresh));
    }
    delete checkpoint.buffers[room];
  }
  async function publishPending() {
    if (!checkpoint.pending.length) return;
    await run.commit({ events: checkpoint.pending });
    checkpoint.pending = [];
    await save();
  }
  const nextDeadline = () =>
    Math.min(...Object.values(checkpoint.buffers).map((buffer) => buffer.deadline));
  async function flush(rules: MessagePriority) {
    let changed = false;
    for (const [room, buffer] of Object.entries(checkpoint.buffers)) {
      const kept = buffer.events.filter((event) => lane(event, rules) !== 'muted');
      if (kept.length !== buffer.events.length) {
        buffer.events = kept;
        changed = true;
      }
      if (
        buffer.deadline <= Date.now() ||
        kept.length === 0 ||
        kept.some((event) => lane(event, rules) === 'attention')
      ) {
        freeze(room);
        changed = true;
      }
    }
    if (changed) {
      await save();
      await publishPending();
    }
  }
  async function finish() {
    while (Number.isFinite(nextDeadline())) {
      await sleep(Math.max(0, nextDeadline() - Date.now()), undefined, { signal: run.signal });
      await flush(await policy());
    }
  }
  await publishPending();
  if (Object.keys(checkpoint.buffers).length) await flush(await policy());
  return {
    checkpoint,
    seen,
    topicSeen,
    save,
    policy,
    async accept(
      room: string,
      events: Event[],
      pageIds: Record<string, number>,
      collectedAt: number,
      recorded: Record<string, number>[],
      topics: Record<string, string>,
    ) {
      const rules = await policy();
      await flush(rules);
      // flush() can checkpoint an older batch and fail while publishing it.
      // Only mark this page once its events can be saved in the same checkpoint.
      for (const map of recorded) Object.assign(map, pageIds);
      for (const [id, at] of Object.entries(pageIds)) {
        const thread = topics[id];
        if (thread) topicSeen(room, thread)[id] = at;
      }
      for (const event of events) {
        const priority = lane(event, rules);
        if (priority === 'muted') continue;
        const buffer = (checkpoint.buffers[room] ??= {
          deadline: collectedAt + 15_000,
          events: [],
        });
        buffer.events.push(event);
        if (priority === 'attention') freeze(room);
      }
      await save();
      await publishPending();
    },
    // Slow Feishu requests must not delay another chat's fixed delivery deadline.
    // All checkpoint mutation stays in this run and uses one serial execution path.
    async read(args: string[], individualResource = false) {
      run.signal.throwIfAborted();
      run.progress('im.read');
      const response = run.request('cli', args).then(
        (value) => ({ value }),
        (error: unknown) => ({ error }),
      );
      const tick = Symbol('due');
      let outcome;
      while (Number.isFinite(nextDeadline())) {
        let timer: NodeJS.Timeout | undefined;
        try {
          outcome = await Promise.race([
            response,
            new Promise<typeof tick>((resolve) => {
              timer = setTimeout(() => resolve(tick), Math.max(0, nextDeadline() - Date.now()));
            }),
          ]);
        } finally {
          clearTimeout(timer);
        }
        if (outcome !== tick) break;
        await flush(await policy());
      }
      const result = outcome === undefined || outcome === tick ? await response : outcome;
      if ('value' in result) return result.value;
      // Resource failures are handled by the collector. Keep other rooms moving
      // while read() and the final finish() enforce their delivery deadlines.
      const error = result.error;
      if (
        individualResource &&
        error instanceof ChannelError &&
        (error.code === 'not_found' || error.code === 'insufficient_scope')
      )
        return inaccessibleResource;
      if (!run.signal.aborted && error instanceof ChannelError && error.code === 'unavailable')
        recoverableReads.add(error);
      throw error;
    },
    finish,
  };
}
