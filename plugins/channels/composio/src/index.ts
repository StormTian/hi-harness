import { createHash, randomUUID } from 'node:crypto';
import { join } from 'node:path';
import {
  Composio,
  ComposioToolInputRequiredError,
  ComposioInvalidToolArgumentsError,
  type ToolRouterSessionExecuteResponse,
} from '@composio/core';
import { z } from 'zod';
import {
  ChannelError,
  type ChannelSettings,
  type ChannelCapability,
  type ChannelChange,
  type AuthorizationStatus,
  type JsonValue,
  type RequestContext,
} from '@hi-harness/contracts';
import type { ChannelPluginFactory } from '@hi-harness/plugin-sdk';
import { readOptionalTextFile, writePrivateTextFile, removePrivateFile } from '@hi-harness/fs';
import { projectAccess, readProject, projectRequest } from './project.js';
import { applicationCatalog, presentation } from './catalog.js';
import { activityPreview, activityTitle, displayFields } from './activity.js';

export const manifest = {
  id: 'composio',
  name: 'Composio',
  kind: 'channel',
  version: '0.1.0',
  contractVersion: 1,
  implementation: 'experimental',
} as const;
const slug = z.string().regex(/^[a-z0-9_][a-z0-9_-]{0,127}$/);
const jsonObject = z.record(z.string(), z.json());
const remoteTool = z.object({
  slug: z.string(),
  name: z.string(),
  description: z.string(),
  toolkit: z.object({ slug: z.string() }),
  input_parameters: jsonObject,
});
const toolkitAuth = z.object({
  composio_managed_auth_schemes: z.array(z.string()),
  auth_config_details: z.array(
    z.object({
      mode: z.string(),
      fields: z.object({
        auth_config_creation: z.object({ required: z.array(z.unknown()) }),
      }),
    }),
  ),
});
const projectConfigs = z.object({
  items: z.array(
    z.object({
      id: z.string(),
      name: z.string(),
      auth_scheme: z.string(),
      status: z.string(),
      is_enabled_for_tool_router: z.boolean(),
      toolkit: z.object({ slug: z.string() }),
    }),
  ),
  next_cursor: z.string().nullish(),
});
const accountFile = z.object({ project: z.string(), account: z.string() });
const githubProfile = z.object({ login: z.string().trim().min(1) });
async function pages<T>(
  read: (
    cursor?: string,
  ) => Promise<{ items: readonly T[]; nextCursor?: string | null | undefined }>,
) {
  const result: T[] = [];
  let cursor: string | null | undefined;
  do {
    const page = await read(cursor ?? undefined);
    result.push(...page.items);
    cursor = page.nextCursor;
  } while (cursor);
  return result;
}
export function toolResult(result: ToolRouterSessionExecuteResponse): JsonValue {
  if (result.resultType === 'blocked') throw new ChannelError('insufficient_scope');
  if (result.resultType === 'failed') throw new ChannelError('unavailable');
  return z.json().parse({
    resultType: result.resultType,
    data: result.data ?? null,
    ...(result.logId ? { logId: result.logId } : {}),
  }) as JsonValue;
}
function owner(context: RequestContext) {
  return createHash('sha256')
    .update(JSON.stringify([context.scope.tenantId, context.scope.accountId, context.principalId]))
    .digest('hex');
}
export const channelPlugin: ChannelPluginFactory = {
  id: manifest.id,
  configurationOptional: true,
  async configure(_value, { dataDirectory }) {
    const directoryFor = (context: RequestContext) =>
      join(dataDirectory, 'channels', 'composio', owner(context));
    const catalog = applicationCatalog(
      join(dataDirectory, 'channels', 'composio', 'public-market'),
      manifest.id,
    );
    const creating = new Map<string, Promise<string>>();
    return {
      manifest,
      async close() {},
      applications(context, query) {
        return catalog(directoryFor(context), query);
      },
      bind(context, id, connectionId) {
        if (!slug.safeParse(id).success) throw new ChannelError('invalid_input');
        const directory = directoryFor(context);
        const access = projectAccess(dataDirectory, directory, connectionId);
        const file = join(directory, 'accounts', connectionId + '.json');
        const user = 'hh-' + connectionId;
        let flow: { id: string; status: () => Promise<AuthorizationStatus> } | undefined;
        async function client() {
          const project = await readProject(directory);
          if (!project) throw new ChannelError('unauthorized');
          return {
            project,
            sdk: new Composio({
              apiKey: null,
              orgApiKey: null,
              userApiKey: project.userKey,
              orgId: project.org,
              projectId: project.id,
              defaultHeaders: { 'x-org-id': project.org, 'x-project-id': project.id },
              allowTracking: false,
              logLevel: 'silent',
              baseURL: 'https://backend.composio.dev',
            }),
          };
        }
        type Project = NonNullable<Awaited<ReturnType<typeof readProject>>>;
        let selectedConfig: string | undefined;
        let openingSetup = false;
        async function metadata(project: Project) {
          return toolkitAuth.parse(
            await projectRequest(directory, project, '/api/v3.1/toolkits/' + id),
          );
        }
        async function options(project: Project) {
          const [toolkit, configs] = await Promise.all([
            metadata(project),
            pages(async (cursor) => {
              const query = new URLSearchParams({ toolkit_slug: id, limit: '50' });
              if (cursor) query.set('cursor', cursor);
              const page = projectConfigs.parse(
                await projectRequest(directory, project, '/api/v3.1/auth_configs?' + query),
              );
              return {
                items: page.items.filter((c) => c.toolkit.slug.toLowerCase() === id),
                nextCursor: page.next_cursor,
              };
            }),
          ]);
          const enabled = configs.filter(
            (c) => c.status === 'ENABLED' && c.is_enabled_for_tool_router,
          );
          if (enabled.length)
            return enabled.map((c) => ({
              id: c.id,
              label: c.name || c.auth_scheme.replaceAll('_', ' '),
            }));
          if (configs.length) return [];
          if (toolkit.composio_managed_auth_schemes.length)
            return [{ id: 'managed', label: 'OAuth' }];
          return toolkit.auth_config_details
            .filter((s) => s.mode !== 'NO_AUTH' && !s.fields.auth_config_creation.required.length)
            .map((s) => ({ id: 'custom:' + s.mode, label: s.mode.replaceAll('_', ' ') }));
        }
        async function account(project: string) {
          const text = await readOptionalTextFile(file);
          if (!text) return undefined;
          const saved = accountFile.parse(JSON.parse(text));
          if (saved.project !== project) throw new ChannelError('unauthorized');
          return saved.account;
        }
        return {
          connectionId,
          prepareConnection: access.prepareConnection,
          authorization: {
            async choices() {
              const bound = await readProject(directory);
              if (bound) {
                const choices = await options(bound);
                if (!choices.length && !openingSetup)
                  return {
                    status: 'choose',
                    label:
                      '请先在 Composio 的「Auth Configs」中为此应用添加或启用授权方式，再回来连接账号。',
                    labels: {
                      en: 'Add or enable an authorization method for this app in Composio, then return to connect your account.',
                    },
                    choices: [
                      {
                        id: 'setup',
                        label: '前往 Composio 设置授权',
                        labels: { en: 'Open Composio Auth Configs' },
                      },
                    ],
                  };
                if (choices.length > 1 && !choices.some((c) => c.id === selectedConfig))
                  return {
                    status: 'choose',
                    label: '选择此项目的授权方式',
                    labels: { en: 'Choose an authorization method' },
                    choices,
                  };
                return;
              }
              const projects = await access.projects();
              if (projects.length)
                return {
                  status: 'choose',
                  label: '选择要使用的 Composio 项目',
                  labels: { en: 'Choose a Composio project' },
                  choices: projects.map((p) => ({
                    id: p.id,
                    label: projects.some((other) => other.id !== p.id && other.name === p.name)
                      ? p.name + ' · ' + p.id
                      : p.name,
                  })),
                };
            },
            async select(_context, choice) {
              if (await readProject(directory)) {
                openingSetup = choice === 'setup';
                selectedConfig = choice;
                return;
              }
              const project = (await access.projects()).find((p) => p.id === choice);
              if (!project) throw new ChannelError('invalid_input');
              await access.select(project);
            },
            async begin(_context, signal) {
              if (!(await readProject(directory))) {
                if (await access.userKey()) {
                  const flowId = randomUUID();
                  flow = {
                    id: flowId,
                    status: async () => ((await access.projects()).length ? 'continue' : 'pending'),
                  };
                  return {
                    flowId,
                    authorizationUrl: 'https://platform.composio.dev',
                    hosted: true,
                    expiresAt: new Date(Date.now() + 600000).toISOString(),
                  };
                }
                const login = await access.login(signal);
                let status: AuthorizationStatus = 'pending';
                void login.complete.then(
                  (s) => {
                    status = s;
                  },
                  () => {
                    status = 'failed';
                  },
                );
                flow = { id: login.flow.flowId, status: async () => status };
                return { ...login.flow, hosted: true };
              }
              const { project, sdk } = await client();
              const choices = await options(project);
              const choice = choices.find((c) => c.id === selectedConfig) ?? choices[0];
              selectedConfig = undefined;
              openingSetup = false;
              if (!choice) {
                const flowId = randomUUID();
                let nextCheck = Date.now() + 5000;
                flow = {
                  id: flowId,
                  status: async () => {
                    if (Date.now() < nextCheck) return 'pending';
                    nextCheck = Date.now() + 5000;
                    return (await options(project)).length ? 'continue' : 'pending';
                  },
                };
                return {
                  flowId,
                  authorizationUrl: 'https://dashboard.composio.dev/~/project/auth-configs',
                  hosted: true,
                  expiresAt: new Date(Date.now() + 600000).toISOString(),
                };
              }
              let configId = choice.id;
              if (configId === 'managed' || configId.startsWith('custom:')) {
                const key = JSON.stringify([project.org, project.id, id, configId]);
                let pending = creating.get(key);
                if (!pending) {
                  const type = choice.id;
                  pending = (async () => {
                    // Another connection may have provisioned this config since discovery.
                    const existing = (await options(project)).find(
                      (c) => c.id !== 'managed' && !c.id.startsWith('custom:'),
                    );
                    if (existing) return existing.id;
                    type Custom = Extract<
                      Parameters<typeof sdk.authConfigs.create>[1],
                      { type: 'use_custom_auth' }
                    >;
                    const result = await sdk.authConfigs.create(
                      id,
                      type === 'managed'
                        ? { type: 'use_composio_managed_auth', isEnabledForToolRouter: true }
                        : {
                            type: 'use_custom_auth',
                            authScheme: type.slice(7) as Custom['authScheme'],
                            credentials: {},
                            isEnabledForToolRouter: true,
                          },
                    );
                    return result.id;
                  })().finally(() => creating.delete(key));
                  creating.set(key, pending);
                }
                configId = await pending;
              }
              signal.throwIfAborted();
              const link = await sdk.connectedAccounts.link(user, configId, {}, { signal });
              if (!link.redirectUrl) throw new ChannelError('unavailable');
              const flowId = randomUUID();
              flow = {
                id: flowId,
                status: async () => {
                  const linked = await sdk.connectedAccounts.get(link.id);
                  if (linked.status === 'ACTIVE') {
                    if (linked.toolkit.slug.toLowerCase() !== id)
                      throw new ChannelError('unauthorized');
                    await writePrivateTextFile(
                      file,
                      JSON.stringify({ project: project.id, account: link.id }),
                    );
                    return 'ready';
                  }
                  return ['INITIATED', 'INITIALIZING'].includes(linked.status)
                    ? 'pending'
                    : 'failed';
                },
              };
              return {
                flowId,
                authorizationUrl: link.redirectUrl,
                hosted: true,
                expiresAt: new Date(Date.now() + 600000).toISOString(),
              };
            },
            async status(_context, flowId) {
              return flow?.id === flowId ? flow.status() : 'expired';
            },
            async revoke() {
              const project = await readProject(directory);
              if (!project) return;
              const linked = await account(project.id);
              if (linked) {
                await (await client()).sdk.connectedAccounts.delete(linked);
                await removePrivateFile(file);
              }
            },
          },
          plugin: {
            manifest,
            presentation: presentation(id),
            async create(host) {
              const { project, sdk } = await client();
              let linked: string | undefined;
              let accountLabel: string | undefined;
              let listening = false;
              let stopped = false;
              let retry: ReturnType<typeof setTimeout> | undefined;
              let state: ChannelSettings['listener'] = 'idle';
              let lastReceivedAt: string | undefined;
              let subscriptions: ChannelSettings['subscriptions'] = [];
              const titles = new Map<string, string>();
              const writes = new Set<Promise<unknown>>();
              async function githubAccountLabel(connectedAccountId: string) {
                try {
                  const { status, data } = await sdk.tools.proxyExecute(
                    {
                      endpoint: 'https://api.github.com/user',
                      method: 'GET',
                      connectedAccountId,
                      userId: user,
                    },
                    { signal: AbortSignal.any([host.signal, AbortSignal.timeout(5000)]) },
                  );
                  const profile = githubProfile.safeParse(data);
                  if (status === 200 && profile.success) return '@' + profile.data.login;
                } catch {
                  // Profile lookup is optional for an active connection.
                }
                return 'GitHub account';
              }
              async function getTool(name: string) {
                const tool = remoteTool.parse(
                  await projectRequest(
                    directory,
                    project,
                    '/api/v3.1/tools/' + encodeURIComponent(name),
                  ),
                );
                if (tool.toolkit.slug.toLowerCase() !== id || tool.slug !== name)
                  throw new ChannelError('unsupported');
                return tool;
              }
              async function getEvent(name: string) {
                const event = await sdk.triggers.getType(name, { signal: host.signal });
                if (event.toolkit.slug.toLowerCase() !== id || event.slug !== name)
                  throw new ChannelError('unsupported');
                titles.set(event.slug, event.name);
                return event;
              }
              async function active() {
                if (!linked) return;
                subscriptions = await pages(async (cursor) => {
                  const page = await sdk.triggers.listActive(
                    { connectedAccountIds: [linked!], limit: 100, ...(cursor ? { cursor } : {}) },
                    { signal: host.signal },
                  );
                  return {
                    items: page.items
                      .filter((t) => !t.disabledAt && t.connectedAccountId === linked)
                      .map((t) => ({
                        id: t.id,
                        label: titles.get(t.triggerName) ?? activityTitle(t.triggerName, id),
                        scope: displayFields(jsonObject.parse(t.triggerConfig)),
                      })),
                    nextCursor: page.nextCursor,
                  };
                });
              }
              function reportFailure(phase: string) {
                if (host.signal.aborted) return;
                const now = new Date().toISOString();
                host.reportSyncStatus?.({
                  groupId: 'events',
                  runId: randomUUID(),
                  state: 'failed',
                  phase,
                  startedAt: now,
                  lastProgressAt: now,
                  endedAt: now,
                  error: 'unavailable',
                });
              }
              function failed(phase: string) {
                if (stopped || host.signal.aborted) return;
                state = 'unavailable';
                reportFailure(phase);
                retry ??= setTimeout(() => {
                  retry = undefined;
                  void reconcile(true);
                }, 15000).unref();
              }
              let pending: Promise<void> = Promise.resolve();
              function reconcile(restart = false) {
                const next = pending.then(async () => {
                  if (stopped || host.signal.aborted) return;
                  try {
                    await active();
                    if (stopped || host.signal.aborted) return;
                    if (listening && (restart || !subscriptions.length)) {
                      await sdk.triggers.unsubscribe();
                      listening = false;
                    }
                    if (!subscriptions.length) {
                      state = 'idle';
                      return;
                    }
                    if (listening) return;
                    state = 'waiting';
                    await sdk.triggers.subscribe(
                      (message) => {
                        if (
                          stopped ||
                          host.signal.aborted ||
                          message.userId !== user ||
                          message.metadata.connectedAccount.id !== linked ||
                          !subscriptions.some((s) => s.id === message.id)
                        )
                          return;
                        const timestamp = new Date().toISOString();
                        const work = (async () => {
                          const raw = z.json().parse(message.payload ?? {});
                          const preview = activityPreview(
                            titles.get(message.triggerSlug) ??
                              activityTitle(message.triggerSlug, id),
                            raw,
                          );
                          await host.publish({
                            request_id: randomUUID(),
                            timestamp,
                            client: {
                              os: 'cloud',
                              app: id,
                              detail: { trigger: message.triggerSlug, subscription: message.id },
                            },
                            body: { ...preview, raw },
                            decision_preview: { body: preview },
                          });
                          lastReceivedAt = timestamp;
                          state = 'receiving';
                        })();
                        writes.add(work);
                        void work.catch(() => failed('publish')).finally(() => writes.delete(work));
                      },
                      { userId: user, ...(linked ? { connectedAccountId: linked } : {}) },
                      () => failed('subscription'),
                    );
                    listening = true;
                  } catch {
                    failed('subscription');
                  }
                });
                pending = next;
                return next;
              }
              return {
                account: () => accountLabel,
                capabilities: () => ({
                  ingress: linked ? ['stream'] : [],
                  outbound: false,
                  resumable: false,
                }),
                async start() {
                  linked = await account(project.id);
                  if (linked) {
                    const current = await sdk.connectedAccounts.get(linked);
                    if (current.status !== 'ACTIVE' || current.toolkit.slug.toLowerCase() !== id)
                      throw new ChannelError('unauthorized');
                    const label =
                      id === 'github'
                        ? githubAccountLabel(linked)
                        : current.alias || current.wordId || undefined;
                    [accountLabel] = await Promise.all([label, reconcile()]);
                  } else {
                    const info = await metadata(project);
                    if (!info.auth_config_details.some((s) => s.mode === 'NO_AUTH'))
                      throw new ChannelError('unauthorized');
                  }
                },
                async stop() {
                  stopped = true;
                  clearTimeout(retry);
                  await sdk.triggers.unsubscribe();
                  await pending;
                  await sdk.triggers.unsubscribe();
                  await Promise.allSettled(writes);
                },
                async discover(q) {
                  const limit = q.limit ?? 12;
                  if (q.kind === 'tools') {
                    if (q.id) {
                      const t = await getTool(q.id);
                      return {
                        items: [
                          {
                            id: t.slug,
                            name: t.name,
                            description: t.description,
                            parameters: t.input_parameters,
                          },
                        ],
                      };
                    }
                    const params = new URLSearchParams({
                      toolkit_slug: id,
                      limit: String(limit),
                      ...(q.cursor ? { cursor: q.cursor } : {}),
                      ...(q.query ? { query: q.query } : {}),
                    });
                    const page = z
                      .object({ items: z.array(remoteTool), next_cursor: z.string().nullish() })
                      .parse(await projectRequest(directory, project, '/api/v3.1/tools?' + params));
                    return {
                      ...(page.next_cursor ? { nextCursor: page.next_cursor } : {}),
                      items: page.items
                        .filter((t) => t.toolkit.slug.toLowerCase() === id)
                        .map((t) => ({
                          id: t.slug,
                          name: t.name,
                          description: t.description.slice(0, 600),
                        })),
                    };
                  }
                  if (!linked) return { items: [] };
                  if (q.id) {
                    const t = await getEvent(q.id);
                    return {
                      items: [
                        {
                          id: t.slug,
                          name: t.name,
                          description: t.description,
                          parameters: jsonObject.parse(t.config),
                        },
                      ],
                    };
                  }
                  const offset = Number(q.cursor ?? 0);
                  if (!Number.isSafeInteger(offset) || offset < 0)
                    throw new ChannelError('invalid_input');
                  const results: ChannelCapability[] = [];
                  const terms = (q.query ?? '').toLowerCase().split(/\s+/).filter(Boolean);
                  let cursor: string | undefined;
                  do {
                    const page = await sdk.triggers.listTypes(
                      { toolkits: [id], limit: 100, ...(cursor ? { cursor } : {}) },
                      { signal: host.signal },
                    );
                    for (const t of page.items) {
                      titles.set(t.slug, t.name);
                      const text = (t.slug + ' ' + t.name + ' ' + t.description).toLowerCase();
                      if (terms.every((term) => text.includes(term)))
                        results.push({
                          id: t.slug,
                          name: t.name,
                          description: t.description.slice(0, 600),
                        });
                    }
                    cursor = page.nextCursor ?? undefined;
                  } while (cursor && results.length <= offset + limit);
                  return {
                    items: results.slice(offset, offset + limit),
                    ...(results.length > offset + limit
                      ? { nextCursor: String(offset + limit) }
                      : {}),
                  };
                },
                async settings() {
                  return {
                    subscriptions,
                    listener: state,
                    ...(lastReceivedAt ? { lastReceivedAt } : {}),
                  };
                },
                async configure(change: ChannelChange) {
                  if (!linked) throw new ChannelError('unsupported');
                  if (change.action === 'subscribe') {
                    await getEvent(change.trigger);
                    await sdk.triggers.create(user, change.trigger, {
                      connectedAccountId: linked,
                      triggerConfig: change.config,
                    });
                  } else {
                    await active();
                    if (!subscriptions.some((t) => t.id === change.id))
                      throw new ChannelError('invalid_input');
                    await sdk.triggers.delete(change.id);
                  }
                  await reconcile();
                },
                async invokeTool(name, input) {
                  await getTool(name);
                  const args = jsonObject.parse(input);
                  const session = await sdk.create(user, {
                    toolkits: [id],
                    tools: { [id]: { enable: [name] } },
                    manageConnections: false,
                    ...(linked ? { connectedAccounts: { [id]: linked } } : {}),
                  });
                  let result;
                  try {
                    // The session already pins the account. A per-call selector requires the project's multi-account feature.
                    result = await session.execute(name, args);
                  } catch (error) {
                    if (error instanceof ComposioToolInputRequiredError)
                      throw new ChannelError('unsupported');
                    if (error instanceof ComposioInvalidToolArgumentsError)
                      throw new ChannelError('invalid_input');
                    throw new ChannelError('unknown_outcome');
                  }
                  return toolResult(result);
                },
                async deliver() {
                  throw new ChannelError('unsupported');
                },
              };
            },
          },
        };
      },
    };
  },
};
