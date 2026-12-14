import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import {
  ApplicationError,
  ReplyStyleSchema,
  assertAccountScope,
  assertDataScope,
  dataScopeKey,
  type AccountRequestContext,
  type AgentDefinition,
  type AgentDefineProvider,
  type RequestContext,
  type AgentView,
  type JsonValue,
} from '@hi-harness/contracts';
import type { SqliteStorageHandle } from '@hi-harness/storage';
import type { AgentDirectory } from './api.js';
interface Directory {
  agents: StoredAgent[];
  creations: Record<string, string>;
}
type PersonaLanguage = NonNullable<AgentDefinition['initialDisplayLanguage']>;
interface StoredAgent extends Omit<AgentView, 'usesDefaultName'> {
  initialDisplayLanguage?: PersonaLanguage;
  /** Keep the original creation name for idempotent create retries. */
  nameOverride?: string;
}

const styleCollection = 'agent_config_variables';
const styleId = 'agent.main.expression_style';

function storedReplyStyle(raw: unknown): import('@hi-harness/contracts').ReplyStyle {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const entries = [];
  for (const [key, value] of Object.entries(raw)) {
    if (!Object.hasOwn(ReplyStyleSchema.shape, key)) continue;
    const field = ReplyStyleSchema.shape[key as keyof typeof ReplyStyleSchema.shape];
    if (field.safeParse(value).success) entries.push([key, value]);
  }
  return Object.fromEntries(entries);
}

export function createAgentDirectory(
  storage: Pick<SqliteStorageHandle, 'readRecordValue' | 'transaction' | 'accountTransaction'>,
  provider?: AgentDefineProvider,
  displayLanguage?: { read(): Promise<PersonaLanguage>; readonly current: PersonaLanguage },
): AgentDirectory {
  async function access<T>(
    context: AccountRequestContext,
    operation: (directory: Directory) => T | Promise<T>,
  ): Promise<T> {
    assertAccountScope(context.scope);
    return storage.accountTransaction(context, async (tx) => {
      const previous = await tx.get('agent_directory_v1', 'directory');
      const directory: Directory = previous
        ? (previous.value as unknown as Directory)
        : {
            agents: [
              {
                accountId: context.scope.accountId,
                agentId: 'default',
                name: 'hi bot',
                initialDisplayLanguage: (await displayLanguage?.read()) ?? 'en',
                createdAt: new Date().toISOString(),
              },
            ],
            creations: {},
          };
      const before = JSON.stringify(directory);
      const value = await operation(directory);
      if (!previous || JSON.stringify(directory) !== before)
        await tx.put('agent_directory_v1', {
          id: 'directory',
          expectedRevision: previous?.revision ?? null,
          value: directory as unknown as JsonValue,
        });
      return structuredClone(value);
    });
  }
  const agentContext = (context: AccountRequestContext, agentId: string): RequestContext => ({
    ...context,
    scope: {
      tenantId: context.scope.tenantId,
      accountId: context.scope.accountId,
      agentId,
    },
  });
  async function definition(context: RequestContext, agent: StoredAgent): Promise<AgentDefinition> {
    if (!provider) throw new ApplicationError('unavailable', 'AgentDefineProvider is unavailable');
    try {
      const { nameOverride, initialDisplayLanguage, ...original } = agent;
      const value = await provider.resolve(structuredClone(context), {
        agent: structuredClone(original),
      });
      assertDataScope(value.scope);
      const validPath = (value: unknown) =>
        typeof value === 'string' &&
        value.length <= 4096 &&
        !/[\u0000-\u001f]/.test(value) &&
        path.isAbsolute(value);
      if (
        dataScopeKey(value.scope) !== dataScopeKey(context.scope) ||
        typeof value.name !== 'string' ||
        !value.name.trim() ||
        value.name.length > 120 ||
        /[\u0000-\u001f]/.test(value.name) ||
        !validPath(value.workspace) ||
        (value.soulPath !== undefined && !validPath(value.soulPath))
      )
        throw new Error();
      return {
        scope: { ...context.scope },
        name: nameOverride ?? value.name,
        workspace: value.workspace,
        initialDisplayLanguage: initialDisplayLanguage ?? displayLanguage?.current ?? 'en',
        ...(value.soulPath === undefined ? {} : { soulPath: value.soulPath }),
      };
    } catch {
      // Do not reflect provider configuration, paths or remote SDK errors to HTTP clients.
      throw new ApplicationError('unavailable', 'Cannot resolve Agent definition');
    }
  }
  async function view(context: AccountRequestContext, agent: StoredAgent): Promise<AgentView> {
    const { nameOverride, initialDisplayLanguage: _initialDisplayLanguage, ...original } = agent;
    const name = provider
      ? (await definition(agentContext(context, agent.agentId), agent)).name
      : (nameOverride ?? original.name);
    return {
      ...original,
      name,
      ...(original.agentId === 'default' &&
      nameOverride === undefined &&
      (name === 'HH' || name === 'hi bot')
        ? { usesDefaultName: true as const }
        : {}),
    };
  }
  return {
    async readReplyStyle(context, signal) {
      return storedReplyStyle(
        await storage.readRecordValue(context, styleCollection, styleId, signal),
      );
    },
    changeReplyStyle(context, { key, value }) {
      return storage.transaction(context, async (tx) => {
        const record = await tx.get<JsonValue>(styleCollection, styleId);
        const raw = record?.value ?? {};
        if (typeof raw !== 'object' || Array.isArray(raw))
          throw new ApplicationError('conflict', 'Cannot update a malformed reply style record.');
        // Only touch the requested field; preserve keys written by a newer version.
        const next: Record<string, JsonValue> = {
          ...(raw as Readonly<Record<string, JsonValue>>),
          [key]: value,
        };
        if (value === null || (key === 'voice' && value === 'default')) delete next[key];
        if (Object.keys(next).length)
          await tx.put(styleCollection, {
            id: styleId,
            expectedRevision: record?.revision ?? null,
            value: next,
          });
        else if (record) await tx.delete(styleCollection, styleId);
        return storedReplyStyle(next);
      });
    },
    ensureDefault: async (context) =>
      view(
        context,
        await access(
          context,
          (directory) => directory.agents.find((agent) => agent.agentId === 'default')!,
        ),
      ),
    async list(context) {
      const entries = await access(context, (directory) => directory.agents);
      return Promise.all(entries.map((agent) => view(context, agent)));
    },
    async create(context, input) {
      if (
        typeof input.clientAgentId !== 'string' ||
        !/^[A-Za-z0-9_.:-]{1,160}$/.test(input.clientAgentId) ||
        typeof input.name !== 'string' ||
        !input.name.trim() ||
        input.name.length > 120 ||
        /[\u0000-\u001f]/.test(input.name)
      )
        throw new ApplicationError('invalid_request', 'Invalid Agent name or clientAgentId');
      const created = await access(context, async (directory) => {
        const creationKey = createHash('sha256').update(input.clientAgentId).digest('hex');
        const previous = directory.creations[creationKey];
        if (previous) {
          const agent = directory.agents.find((agent) => agent.agentId === previous)!;
          if (agent.name !== input.name)
            throw new ApplicationError('conflict', 'Agent creation key reused');
          return agent;
        }
        if (directory.agents.length >= 100)
          throw new ApplicationError('conflict', 'MVP allows at most 100 Agents per account');
        const agent = {
          accountId: context.scope.accountId,
          agentId: randomUUID(),
          name: input.name,
          initialDisplayLanguage: (await displayLanguage?.read()) ?? 'en',
          createdAt: new Date().toISOString(),
        };
        directory.agents.push(agent);
        directory.creations[creationKey] = agent.agentId;
        return agent;
      });
      return view(context, created);
    },
    async rename(context, agentId, name) {
      if (
        typeof name !== 'string' ||
        !name.trim() ||
        name.length > 120 ||
        /[\u0000-\u001f]/.test(name)
      )
        throw new ApplicationError('invalid_request', 'Invalid Agent name');
      const renamed = await access(context, (directory) => {
        const agent = directory.agents.find((item) => item.agentId === agentId);
        if (!agent) throw new ApplicationError('not_found', 'Agent not found in this account');
        agent.nameOverride = name.trim();
        return agent;
      });
      return view(context, renamed);
    },
    async resolve(context, agentId = 'default') {
      if (typeof agentId !== 'string' || !/^[A-Za-z0-9_.:-]{1,160}$/.test(agentId))
        throw new ApplicationError('invalid_request', 'Invalid agentId');
      await access(context, (directory) => {
        if (!directory.agents.some((agent) => agent.agentId === agentId))
          throw new ApplicationError('not_found', 'Agent not found in this account');
      });
      return agentContext(context, agentId);
    },
    async getDefinition(context) {
      assertDataScope(context.scope);
      const agent = await access(context, (directory) => {
        const entry = directory.agents.find((item) => item.agentId === context.scope.agentId);
        if (!entry) throw new ApplicationError('not_found', 'Agent not found in this account');
        return entry;
      });
      return definition(context, agent);
    },
  };
}
