import { createHash } from 'node:crypto';
import { ChannelError, type ChannelAdapter } from '@hi-harness/contracts';
import type { ChannelPluginContext } from '@hi-harness/plugin-sdk';
import { z } from 'zod';
import type { FeishuIdentity } from './cli.js';

const entry = z
  .strictObject({
    type: z.enum(['person', 'chat', 'rule']),
    id: z.string().min(1),
    label: z.string().trim().min(1),
  })
  .refine((item) => item.type !== 'rule' || ['mention-me', 'mention-all'].includes(item.id));
export type PriorityEntry = z.infer<typeof entry>;
const policy = z.strictObject({ attention: z.array(entry), muted: z.array(entry) });
export type MessagePriority = z.infer<typeof policy>;
const rules: PriorityEntry[] = [
  { type: 'rule', id: 'mention-me', label: '@我' },
  { type: 'rule', id: 'mention-all', label: '@全体' },
];
const directory = z.object({
  owner: z.string(),
  people: z.record(z.string(), z.string()).optional(),
  groups: z.record(z.string(), z.string()).optional(),
});
const change = z.strictObject({ list: z.enum(['attention', 'muted']).nullable(), entry });

export function createMessagePriority(
  host: ChannelPluginContext,
  connectionId: string,
  identity: FeishuIdentity,
) {
  const owner = [identity.tenantKey, identity.appId, identity.openId].join(':');
  const key = 'priority-' + createHash('sha256').update(owner).digest('hex');
  async function read(): Promise<MessagePriority> {
    const saved = await host.loadCheckpoint(connectionId, key);
    return saved === null ? { attention: rules, muted: [] } : policy.parse(saved);
  }
  const handleHttp: NonNullable<ChannelAdapter['handleHttp']> = async (method, path, request) => {
    if (method === 'GET' && path === '/message-priority') return { body: await read() };
    if (method === 'GET' && path === '/message-priority/candidates') {
      const state = directory.nullable().parse(await host.loadCheckpoint(connectionId, 'im'));
      const items = [...rules];
      if (state?.owner === owner) {
        for (const [id, label] of Object.entries(state.groups ?? {}))
          items.push({ type: 'chat', id, label });
        for (const [id, label] of Object.entries(state.people ?? {}))
          items.push({ type: 'person', id, label });
      }
      return { body: { items } };
    }
    if (method !== 'POST' || path !== '/message-priority/set') throw new ChannelError('not_found');
    const input = change.safeParse(request.body);
    if (!input.success) throw new ChannelError('invalid_input');
    const { list, entry: item } = input.data;
    const current = await read();
    const keep = (existing: PriorityEntry) =>
      existing.type !== item.type || existing.id !== item.id;
    const next = { attention: current.attention.filter(keep), muted: current.muted.filter(keep) };
    if (list) next[list].push(item);
    await host.saveCheckpoint(connectionId, next, key, host.signal);
    return { body: next };
  };
  return { read, handleHttp };
}
