import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import { ChannelError, type ChannelAdapter } from '@hi-harness/contracts';
import type { ChannelPluginContext } from '@hi-harness/plugin-sdk';
import type { FeishuIdentity } from './cli.js';

export const watchRoot = z.object({
  id: z.string(),
  kind: z.enum(['docx', 'wiki', 'folder']),
  token: z.string().regex(/^[a-zA-Z0-9]+$/),
  url: z.string(),
  descendants: z.boolean(),
});
export type WatchRoot = z.infer<typeof watchRoot>;

export function parseWatchLink(value: string) {
  const url = URL.parse(value);
  const path = url?.pathname.match(/^\/(docx|wiki|drive\/folder)\/([a-zA-Z0-9]+)\/?$/);
  if (
    !url ||
    url.protocol !== 'https:' ||
    !/(^|\.)feishu\.cn$/.test(url.hostname) ||
    url.port ||
    url.username ||
    url.password ||
    !path
  )
    throw new ChannelError('invalid_input');
  const kind = path[1] === 'drive/folder' ? 'folder' : path[1] === 'wiki' ? 'wiki' : 'docx';
  return { kind, token: path[2]!, url: url.origin + url.pathname.replace(/\/$/, '') } as const;
}

export function createDocWatch(
  host: ChannelPluginContext,
  connectionId: string,
  identity: FeishuIdentity,
) {
  const owner = JSON.stringify([identity.appId, identity.tenantKey, identity.openId]);
  const key = 'watch-' + createHash('sha256').update(owner).digest('hex');
  const list = async () =>
    watchRoot.array().parse((await host.loadCheckpoint(connectionId, key)) ?? []);
  const handleHttp: NonNullable<ChannelAdapter['handleHttp']> = async (method, path, request) => {
    const roots = await list();
    async function view(entries: WatchRoot[]) {
      const state = z
        .object({
          owner: z.string(),
          documents: z.record(z.string(), z.object({ title: z.string().optional() })),
          restricted: z.string().array(),
          inaccessibleDocuments: z.string().array(),
        })
        .nullable()
        .parse(await host.loadCheckpoint(connectionId, 'docs'));
      return {
        body: {
          roots: entries.map((root) => {
            const title =
              state?.owner === owner && root.kind === 'docx' && state.documents[root.token]?.title;
            return title ? { ...root, title } : root;
          }),
          restricted: state?.owner === owner ? state.restricted : [],
          inaccessibleDocuments: state?.owner === owner ? state.inaccessibleDocuments : [],
        },
      };
    }
    if (method === 'GET' && path === '/watch') return view(roots);
    if (method !== 'POST' || !['/watch/add', '/watch/remove'].includes(path))
      throw new ChannelError('not_found');
    let next: WatchRoot[];
    if (path === '/watch/add') {
      const input = z
        .strictObject({ url: z.string().max(2048), descendants: z.boolean() })
        .safeParse(request.body);
      if (!input.success) throw new ChannelError('invalid_input');
      const link = parseWatchLink(input.data.url);
      const existing = roots.find((r) => r.kind === link.kind && r.token === link.token);
      const entry = {
        ...link,
        id: existing?.id ?? randomUUID(),
        descendants: link.kind !== 'docx' && input.data.descendants,
      };
      next = [...roots.filter((r) => r.id !== entry.id), entry];
    } else {
      const input = z.strictObject({ id: z.string().min(1) }).safeParse(request.body);
      if (!input.success) throw new ChannelError('invalid_input');
      next = roots.filter((r) => r.id !== input.data.id);
    }
    await host.saveCheckpoint(connectionId, next, key, host.signal);
    return view(next);
  };
  return { list, handleHttp };
}
