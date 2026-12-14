import { createHash } from 'node:crypto';
import { ChannelError, type ChannelAdapter } from '@hi-harness/contracts';
import type { ChannelPluginContext } from '@hi-harness/plugin-sdk';
import { z } from 'zod';
import type { createFeishuAccess } from './authorization.js';
import type { FeishuIdentity } from './cli.js';

const scopes = {
  docSearch: ['search:docs:read'],
  chatSend: ['im:message', 'im:message.send_as_user'],
  mailRead: [
    'mail:user_mailbox:readonly',
    'mail:user_mailbox.message:readonly',
    'mail:user_mailbox.message.address:read',
    'mail:user_mailbox.message.subject:read',
    'mail:user_mailbox.message.body:read',
  ],
  mailSend: [
    'mail:user_mailbox.message:send',
    'mail:user_mailbox.message:modify',
    'mail:user_mailbox:readonly',
  ],
};
const feature = z.enum(['docSearch', 'chatSend', 'mailRead', 'mailSend']);
export type Feature = z.infer<typeof feature>;
const change = z.strictObject({ feature, enabled: z.boolean() });
const preferences = z.partialRecord(feature, z.number().positive());

export async function createPermissions(
  host: ChannelPluginContext,
  identity: FeishuIdentity,
  granted: Set<string>,
  access: ReturnType<typeof createFeishuAccess>,
  mailChanged: (since: number | undefined) => Promise<void>,
) {
  const key =
    'permissions-' +
    createHash('sha256')
      .update(JSON.stringify([identity.appId, identity.tenantKey, identity.openId]))
      .digest('hex');
  // OAuth belongs to the account. Each agent opts in separately, starting at its own activation time.
  let enabled = preferences.parse((await host.loadCheckpoint('feishu', key)) ?? {});
  let mailboxMissing = false;
  let pending: Awaited<ReturnType<typeof access.extend>>;
  const allowed = (id: Feature, granted: Set<string>) =>
    !!enabled[id] && scopes[id].every((s) => granted.has(s));
  const expired = feature.options.filter((id) => enabled[id] && !allowed(id, granted));
  if (expired.length) {
    for (const id of expired) delete enabled[id];
    await host.saveCheckpoint('feishu', enabled, key, host.signal);
  }
  function requirePermission(id: Feature, granted: Set<string>) {
    if (mailboxMissing && (id === 'mailRead' || id === 'mailSend'))
      throw new ChannelError(
        'unavailable',
        undefined,
        'No Feishu mailbox is provisioned for this account.',
      );
    if (!allowed(id, granted))
      throw new ChannelError(
        'insufficient_scope',
        undefined,
        'Enable ' + id + ' in Feishu → Tool permissions and complete authorization.',
      );
  }
  const handleHttp: NonNullable<ChannelAdapter['handleHttp']> = async (method, path, request) => {
    let failed = false;
    if (pending) {
      const status = pending.flow.status;
      if (status !== 'pending') {
        pending = undefined;
        failed = status !== 'ready';
      }
    }
    if (method === 'POST' && path === '/permissions/set') {
      const result = change.safeParse(request.body);
      if (!result.success) throw new ChannelError('invalid_input');
      if (pending) throw new ChannelError('unavailable');
      const { feature: id, enabled: on } = result.data;
      const apply = async () => {
        const next = { ...enabled };
        if (on) next[id] ??= Date.now();
        else delete next[id];
        await host.saveCheckpoint('feishu', next, key, host.signal);
        enabled = next;
        if (id === 'mailRead') await mailChanged(next.mailRead);
      };
      if (on) {
        pending = await access.extend(
          host.request,
          identity,
          scopes[id],
          host.signal,
          async (run) => {
            if (id === 'mailRead' || id === 'mailSend') {
              // Feishu can grant all mail scopes to a user without a mailbox.
              const { data } = z
                .object({ data: z.object({ primary_email_address: z.string().nullish() }) })
                .parse(await run(['mail', 'user_mailboxes', 'profile', '--user-mailbox-id', 'me']));
              mailboxMissing = !data.primary_email_address;
              if (mailboxMissing) return;
            }
            await apply();
          },
        );
      } else await apply();
    }
    return {
      body: {
        enabled: Object.keys(enabled),
        ...(pending ? { authorizationUrl: pending.link.authorizationUrl } : {}),
        failed,
        mailboxMissing,
      },
    };
  };
  return { handleHttp, requirePermission, mailSince: enabled.mailRead };
}
