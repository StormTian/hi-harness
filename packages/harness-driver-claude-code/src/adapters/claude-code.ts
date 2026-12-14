import { randomUUID } from 'node:crypto';
import { isAbsolute } from 'node:path';
import type { ClaudeCodeOptions } from '@hi-harness/harness-driver-claude-code/contract';
import type {
  ApprovalDecision,
  CapabilityDescriptor,
  DriverCapabilities,
  DriverExecution,
  DriverPort,
  HarnessInfo,
  HarnessModel,
  Json,
  ModelSelection,
  RunFailureReason,
  RunResult,
  Snapshot,
  TokenUsage,
  UserInputRequest,
} from '@hi-harness/harness-adapter/driver';
import {
  optional,
  toolFailureText,
  traceText,
  UserInputDeniedError,
} from '@hi-harness/harness-adapter/driver';
import {
  ClaudeCodeClient,
  ClaudeControlError,
  ClaudeTransportError,
  type ClaudeInitializeResponse,
  type ClaudeStreamMessage,
} from './protocol.js';

export type { ClaudeCodeOptions } from '@hi-harness/harness-driver-claude-code/contract';

type PromptInputBlocks = Parameters<DriverPort['run']>[5];
type ToolInvoker = Parameters<DriverPort['run']>[2];
type UserInputQuestion = UserInputRequest['questions'][number];

const MCP_SERVER_NAME = 'hh';
const MCP_TOOL_PREFIX = `mcp__${MCP_SERVER_NAME}__`;
const defaultIdleTimeoutMs = 180_000;
const maxCancelTimeoutMs = 15_000;

interface ActiveTurn {
  id: string;
  cancelled: boolean;
  finished: boolean;
  retrying: boolean;
  approvals: Set<string>;
  userInputs: Set<string>;
  pendingSdkTools: Set<string>;
  callTool: ToolInvoker;
  execution?: DriverExecution;
  activity(): void;
  requestAbort(): void;
  settle(result: ClaudeStreamMessage): void;
  fail(error: Error): void;
}

interface ClaudeCodeSession {
  nativeId: string;
  client: ClaudeCodeClient;
  snapshot: Snapshot;
  version: string;
  persisted: boolean;
  hasTools: boolean;
  mcpCallSeq: number;
  activeModelId?: string;
  activeEffort?: string;
  activePermission?: Snapshot['permission'];
  initialPermissionMode: string;
  activeSystemPrompt: string;
  quarantined?: boolean;
  allowedKinds: Set<'command' | 'file-change' | 'tool'>;
  run?: ActiveTurn;
}

interface ProbeSnapshot {
  version: string;
  models: HarnessModel[];
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function isHhMcpToolName(name: unknown): boolean {
  return typeof name === 'string' && name.startsWith(MCP_TOOL_PREFIX);
}

function extractModels(info: ClaudeInitializeResponse): HarnessModel[] {
  if (!Array.isArray(info.models)) return [];
  const models: HarnessModel[] = [];
  const seen = new Set<string>();
  for (const item of info.models) {
    if (!item || typeof item.value !== 'string' || !item.value || seen.has(item.value)) continue;
    seen.add(item.value);
    const efforts =
      item.supportsEffort && Array.isArray(item.supportedEffortLevels)
        ? item.supportedEffortLevels.filter(
            (level: unknown): level is string => typeof level === 'string' && level.length > 0,
          )
        : [];
    models.push({
      id: item.value,
      name:
        typeof item.displayName === 'string' && item.displayName.trim()
          ? item.displayName.trim()
          : item.value,
      source: 'native',
      ...(typeof item.description === 'string' && item.description.trim()
        ? { description: item.description.trim() }
        : {}),
      ...(item.value === 'default' ? { isDefault: true } : {}),
      ...(efforts.length ? { reasoningEfforts: efforts } : {}),
    });
  }
  return models;
}

function mapApprovalKind(toolName: string): 'command' | 'file-change' | 'tool' {
  if (toolName === 'Bash' || toolName === 'PowerShell') return 'command';
  if (
    toolName === 'Edit' ||
    toolName === 'Write' ||
    toolName === 'MultiEdit' ||
    toolName === 'NotebookEdit'
  )
    return 'file-change';
  return 'tool';
}

function extractUsage(raw: unknown): TokenUsage | undefined {
  const obj = asRecord(raw);
  if (!obj) return undefined;
  const num = (key: string) =>
    typeof obj[key] === 'number' && Number.isFinite(obj[key]) ? Math.max(0, obj[key] as number) : 0;
  const inputTokens = num('input_tokens');
  const cachedInputTokens = num('cache_read_input_tokens') + num('cache_creation_input_tokens');
  const outputTokens = num('output_tokens');
  const outputDetails = asRecord(obj.output_tokens_details);
  const reasoningOutputTokens =
    typeof outputDetails?.thinking_tokens === 'number' &&
    Number.isFinite(outputDetails.thinking_tokens)
      ? Math.max(0, outputDetails.thinking_tokens)
      : 0;
  const totalTokens = inputTokens + cachedInputTokens + outputTokens;
  if (!totalTokens && !inputTokens && !outputTokens) return undefined;
  return {
    inputTokens: inputTokens + cachedInputTokens,
    cachedInputTokens,
    outputTokens,
    reasoningOutputTokens,
    totalTokens,
  };
}

function extractToolResultText(content: unknown): string | undefined {
  if (typeof content === 'string') return traceText(content);
  if (Array.isArray(content)) {
    const parts = content
      .map((entry) => {
        if (typeof entry === 'string') return entry;
        const rec = asRecord(entry);
        return typeof rec?.text === 'string' ? rec.text : '';
      })
      .filter(Boolean);
    if (parts.length) return traceText(parts.join('\n'));
  }
  if (content !== undefined) return traceText(content);
  return undefined;
}

function extractResultErrorText(message: ClaudeStreamMessage): string {
  const parts: string[] = [];
  if (typeof message.result === 'string' && message.result.trim()) {
    parts.push(message.result.trim());
  }
  if (Array.isArray(message.errors)) {
    for (const entry of message.errors) {
      if (typeof entry === 'string' && entry.trim()) parts.push(entry.trim());
    }
  }
  if (parts.length) return parts.join('; ');
  if (typeof message.subtype === 'string' && message.subtype) {
    return `Claude Code turn ended with ${message.subtype}`;
  }
  return 'Claude Code turn failed';
}

function mapFailureReason(error: unknown, status?: number, subtype?: string): RunFailureReason {
  if (error instanceof ClaudeTransportError) return error.reason;
  const message =
    typeof error === 'string' ? error : error instanceof Error ? error.message : String(error);
  if (
    status === 401 ||
    status === 403 ||
    /unauth|invalid.*api.?key|login|not logged in|authentication/i.test(message)
  )
    return 'model_authorization_failed';
  if (status === 429 || /rate.?limit|too many requests/i.test(message)) return 'model_rate_limited';
  if (
    /quota|credit|billing|exhausted|max_budget/i.test(message) ||
    subtype === 'error_max_budget_usd'
  )
    return 'model_quota_exhausted';
  if (/context|prompt is too long|token.?limit|max_tokens/i.test(message))
    return 'model_context_exceeded';
  if (status === 400 || /invalid_request_error|refusal/i.test(message))
    return 'model_request_rejected';
  if (
    (status !== undefined && status >= 500) ||
    /overloaded|service unavailable|529|503|502/i.test(message)
  )
    return 'model_service_unavailable';
  if (/timeout|timed out/i.test(message)) return 'runtime_timeout';
  return 'runtime_failed';
}

function buildUserContent(
  input: string,
  inputBlocks?: PromptInputBlocks,
): string | readonly Record<string, unknown>[] {
  if (!inputBlocks?.length) return input;
  const blocks: Record<string, unknown>[] = [];
  for (const block of inputBlocks) {
    if (block.type === 'text') {
      if (block.text) blocks.push({ type: 'text', text: block.text });
    } else if (block.type === 'image') {
      blocks.push({
        type: 'image',
        source: {
          type: 'base64',
          media_type: block.mimeType,
          data: block.data,
        },
      });
    } else if (block.type === 'resource_link') {
      const label = block.title || block.name;
      blocks.push({ type: 'text', text: label ? `${label} (${block.uri})` : block.uri });
    }
  }
  return blocks.length ? blocks : input;
}

async function applyPermissionMode(
  client: ClaudeCodeClient,
  permission: Snapshot['permission'],
): Promise<void> {
  if (!permission) return;
  if (permission === 'ask') {
    await client.request('set_permission_mode', { mode: 'default' }, 15_000);
    return;
  }
  if (permission === 'full') {
    await client.request('set_permission_mode', { mode: 'bypassPermissions' }, 15_000);
    return;
  }
  try {
    await client.request('set_permission_mode', { mode: 'auto' }, 15_000);
  } catch (error) {
    if (error instanceof ClaudeControlError) {
      await client.request('set_permission_mode', { mode: 'acceptEdits' }, 15_000);
      return;
    }
    throw error;
  }
}

/** Local Claude Code CLI (`claude`) driver using bidirectional stream-json stdio & SDK MCP. */
export class ClaudeCodeDriver implements DriverPort {
  static readonly customModelProtocols = [] as const;
  readonly name = 'claude-code';
  readonly capabilities = {
    tools: true,
    systemPrompt: true,
    resume: true,
    sessionCwd: true,
    sessionEnvironment: true,
    events: true,
    models: true,
    modelSelection: true,
    permission: true,
  };

  private readonly sessions = new Map<string, ClaudeCodeSession>();
  private readonly starting = new Set<Promise<unknown>>();
  private cachedModels?: HarnessModel[];
  private lastProbe?: ProbeSnapshot;
  private probing?: Promise<ProbeSnapshot | undefined>;
  private modelDiscovering?: Promise<readonly HarnessModel[]>;
  private disposed = false;

  constructor(private readonly options: ClaudeCodeOptions) {
    if (
      options.timeoutMs !== undefined &&
      (!Number.isSafeInteger(options.timeoutMs) ||
        options.timeoutMs < 1 ||
        options.timeoutMs > 2_147_483_647)
    )
      throw new Error('Invalid Claude Code timeout');
    if (!isAbsolute(options.cwd)) throw new Error('Claude Code cwd must be absolute');
  }

  private track<T>(operation: Promise<T>): Promise<T> {
    this.starting.add(operation);
    return operation.finally(() => {
      this.starting.delete(operation);
    });
  }

  private async buildEnv(
    signal: AbortSignal | undefined,
    sessionEnv: Snapshot['env'],
    cwd: string,
  ): Promise<NodeJS.ProcessEnv> {
    const shell = this.options.shellEnvironment
      ? await this.options.shellEnvironment.prepare(
          signal ?? new AbortController().signal,
          sessionEnv,
          cwd,
        )
      : undefined;
    return {
      ...(this.options.env ?? process.env),
      ...shell,
      ...sessionEnv,
    };
  }

  private buildArgs(options: {
    forProbe?: boolean;
    mode?: 'create' | 'resume' | 'fork';
    nativeId?: string;
    sourceNativeId?: string;
    systemPrompt?: string;
    modelId?: string;
    effort?: string;
    hasTools?: boolean;
  }): string[] {
    const args: string[] = [
      ...(this.options.commandArgs ?? []),
      '-p',
      '--input-format',
      'stream-json',
      '--output-format',
      'stream-json',
      '--verbose',
      '--include-partial-messages',
      '--permission-prompt-tool',
      'stdio',
      '--allow-dangerously-skip-permissions',
    ];
    if (options.forProbe) {
      args.push('--no-session-persistence');
      return args;
    }
    if (options.mode === 'create' && options.nativeId) {
      args.push('--session-id', options.nativeId);
    } else if (options.mode === 'resume' && options.nativeId) {
      args.push('--resume', options.nativeId);
    } else if (options.mode === 'fork' && options.sourceNativeId && options.nativeId) {
      args.push(
        '--resume',
        options.sourceNativeId,
        '--fork-session',
        '--session-id',
        options.nativeId,
      );
    }
    if (options.systemPrompt) {
      args.push('--append-system-prompt', options.systemPrompt);
    }
    if (options.modelId) {
      args.push('--model', options.modelId);
    }
    if (options.effort) {
      args.push('--effort', options.effort);
    }
    if (options.hasTools) {
      args.push(
        '--mcp-config',
        JSON.stringify({
          mcpServers: { [MCP_SERVER_NAME]: { type: 'sdk', name: MCP_SERVER_NAME } },
        }),
      );
    }
    return args;
  }

  private async probe(): Promise<ProbeSnapshot | undefined> {
    try {
      const env = await this.buildEnv(undefined, undefined, this.options.cwd);
      const { client, info } = await ClaudeCodeClient.start({
        command: this.options.command || 'claude',
        args: this.buildArgs({ forProbe: true }),
        cwd: this.options.cwd,
        env,
        handshakeTimeoutMs: Math.min(this.options.timeoutMs ?? 30_000, 30_000),
      });
      await client.stop();
      const version =
        typeof info.claude_code_version === 'string' && info.claude_code_version.trim()
          ? info.claude_code_version.trim()
          : '1.0.0';
      const models = extractModels(info);
      if (models.length) this.cachedModels = models;
      const snapshot: ProbeSnapshot = {
        version,
        models,
      };
      this.lastProbe = snapshot;
      return snapshot;
    } catch {
      delete this.lastProbe;
      return undefined;
    }
  }

  async describe(): Promise<HarnessInfo> {
    const active = [...this.sessions.values()].find((s) => s.client.alive && !s.quarantined);
    const probe = this.disposed
      ? undefined
      : active
        ? { version: active.version, models: this.cachedModels ?? [] }
        : await (this.probing ??= this.probe().finally(() => {
            delete this.probing;
          }));

    const ready = Boolean(probe);
    const unavailableReason = !probe ? 'Claude Code CLI is unavailable' : undefined;

    return {
      name: this.name,
      version: probe?.version ?? null,
      availability: ready ? 'ready' : 'unavailable',
      ...(unavailableReason ? { unavailableReason } : {}),
      capabilities: {
        ...this.capabilities,
        interrupt: true,
        steer: false,
        currentRunSteer: false,
        nativeApprovals: 'run',
        imageInput: true,
      },
    };
  }

  async describeCapabilities(): Promise<DriverCapabilities> {
    const info = await this.describe();
    const ready: CapabilityDescriptor =
      info.availability === 'ready'
        ? { status: 'supported' }
        : {
            status: 'unavailable',
            reason: info.unavailableReason ?? 'Claude Code CLI is unavailable',
          };
    return {
      protocolVersion: 1,
      capabilities: {
        'workspace.manage': {
          status: 'unsupported',
          reason: 'Claude Code Driver does not implement native workspace management',
        },
        'history.search': {
          status: 'unsupported',
          reason: 'Native history search is not enabled on Claude Code Driver',
        },
        'history.read': {
          status: 'unsupported',
          reason: 'Native history read is not enabled on Claude Code Driver',
        },
        'session.create': ready,
        'session.resume': ready,
        'session.fork':
          info.availability === 'ready'
            ? {
                status: 'supported',
                semantics: {
                  independentConversation: true,
                  isolatedEnvironment: false,
                },
              }
            : ready,
        'session.instructions': ready,
        'session.updateInstructions': ready,
        'session.updateModel': ready,
        'turn.start': ready,
        'turn.reconcile': {
          status: 'unsupported',
          reason: 'Claude Code CLI has no durable run reconciliation',
        },
        'turn.reconcilePersisted': {
          status: 'unsupported',
          reason: 'Claude Code CLI has no durable run reconciliation',
        },
      },
      configuration: [
        {
          name: 'cwd',
          scope: 'session',
          schema: { type: 'string', description: 'Absolute working directory' },
        },
        {
          name: 'env',
          scope: 'session',
          schema: { type: 'object', additionalProperties: { type: 'string' } },
        },
        {
          name: 'model',
          scope: 'session',
          schema: {
            type: 'object',
            properties: {
              id: { type: 'string' },
              reasoningEffort: { type: 'string' },
            },
            required: ['id'],
            additionalProperties: false,
          },
        },
        { name: 'systemPrompt', scope: 'session', schema: { type: 'string' } },
        { name: 'permission', scope: 'session', schema: { enum: ['ask', 'auto', 'full'] } },
      ],
    };
  }

  async listModels(): Promise<readonly HarnessModel[]> {
    if (this.disposed) throw new Error('Driver disposed');
    if (this.cachedModels?.length) return this.cachedModels;
    if (this.lastProbe?.models.length) return this.lastProbe.models;
    return this.track(
      (this.modelDiscovering ??= (async () => {
        const probe = await this.probe();
        return probe?.models ?? [];
      })().finally(() => {
        delete this.modelDiscovering;
      })),
    );
  }

  async create(snapshot: Snapshot): Promise<string> {
    const nativeId = randomUUID();
    return this.track(this.open('create', nativeId, snapshot));
  }

  async resume(nativeId: string, snapshot: Snapshot): Promise<void> {
    const existing = this.sessions.get(nativeId);
    const desiredEffort = snapshot.model?.reasoningEffort;
    const needsReopen =
      existing &&
      (!existing.client.alive ||
        existing.quarantined ||
        existing.activeSystemPrompt !== (snapshot.systemPrompt ?? '') ||
        existing.activeEffort !== desiredEffort ||
        (snapshot.cwd ?? this.options.cwd) !== (existing.snapshot.cwd ?? this.options.cwd) ||
        (snapshot.tools.length > 0 && !existing.hasTools));
    if (existing && !needsReopen) {
      existing.snapshot = snapshot;
      return;
    }
    const persisted = existing ? existing.persisted : true;
    const allowedKinds = existing ? new Set(existing.allowedKinds) : undefined;
    if (existing) {
      this.sessions.delete(nativeId);
      await existing.client.stop().catch(() => {});
    }
    await this.track(this.open(persisted ? 'resume' : 'create', nativeId, snapshot));
    const reopened = this.sessions.get(nativeId);
    if (reopened && allowedKinds) {
      for (const kind of allowedKinds) reopened.allowedKinds.add(kind);
    }
  }

  async fork(nativeId: string, snapshot: Snapshot): Promise<string> {
    const forkId = randomUUID();
    return this.track(this.open('fork', forkId, snapshot, nativeId));
  }

  private async open(
    mode: 'create' | 'resume' | 'fork',
    nativeId: string,
    snapshot: Snapshot,
    sourceNativeId?: string,
  ): Promise<string> {
    if (this.disposed) throw new Error('Driver disposed');
    const cwd = snapshot.cwd ?? this.options.cwd;
    const hasTools = snapshot.tools.length > 0;
    const targetModelId = snapshot.model?.id ?? this.options.model;
    const targetEffort = snapshot.model?.reasoningEffort;
    const env = await this.buildEnv(undefined, snapshot.env, cwd);
    const args = this.buildArgs({
      mode,
      nativeId,
      ...(sourceNativeId ? { sourceNativeId } : {}),
      ...(snapshot.systemPrompt ? { systemPrompt: snapshot.systemPrompt } : {}),
      ...(targetModelId ? { modelId: targetModelId } : {}),
      ...(targetEffort ? { effort: targetEffort } : {}),
      hasTools,
    });

    // Session holder so incoming MCP initialize/tools/list during handshake sees the snapshot.
    let sessionRef: ClaudeCodeSession | undefined;
    const handleControl = async (
      requestId: string,
      request: Record<string, unknown>,
    ): Promise<Record<string, unknown>> => {
      const subtype = request.subtype;
      if (subtype === 'mcp_message') {
        const serverName = typeof request.server_name === 'string' ? request.server_name : '';
        const message = asRecord(request.message);
        if (serverName !== MCP_SERVER_NAME || !message) {
          throw new Error(`Unsupported MCP server request: ${serverName}`);
        }
        return this.handleMcpMessage(sessionRef, snapshot, message);
      }
      if (subtype === 'can_use_tool') {
        if (!sessionRef) {
          return { behavior: 'deny', message: 'Session is not ready' };
        }
        return this.handleCanUseTool(sessionRef, requestId, request);
      }
      throw new Error(`Unsupported Claude Code control request: ${String(subtype)}`);
    };

    let client: ClaudeCodeClient | undefined;
    try {
      const started = await ClaudeCodeClient.start({
        command: this.options.command || 'claude',
        args,
        cwd,
        env,
        handshakeTimeoutMs: Math.min(this.options.timeoutMs ?? 30_000, 30_000),
        ...(hasTools ? { sdkMcpServers: [MCP_SERVER_NAME] } : {}),
        onControlRequest: handleControl,
      });
      client = started.client;

      const version =
        typeof started.info.claude_code_version === 'string' &&
        started.info.claude_code_version.trim()
          ? started.info.claude_code_version.trim()
          : '1.0.0';
      const models = extractModels(started.info);
      if (models.length) this.cachedModels = models;
      const initialPermissionMode =
        typeof started.info.current_permission_mode === 'string' &&
        started.info.current_permission_mode.trim()
          ? started.info.current_permission_mode.trim()
          : 'default';

      if (snapshot.permission) {
        await applyPermissionMode(client, snapshot.permission);
      }

      if (this.disposed || this.sessions.has(nativeId)) {
        throw new Error(this.disposed ? 'Driver disposed' : 'Claude Code session already exists');
      }

      const session: ClaudeCodeSession = {
        nativeId,
        client,
        snapshot,
        version,
        persisted: mode === 'resume' || mode === 'fork',
        hasTools,
        mcpCallSeq: 0,
        ...(targetModelId ? { activeModelId: targetModelId } : {}),
        ...(targetEffort ? { activeEffort: targetEffort } : {}),
        ...(snapshot.permission ? { activePermission: snapshot.permission } : {}),
        initialPermissionMode,
        activeSystemPrompt: snapshot.systemPrompt ?? '',
        allowedKinds: new Set(),
      };
      sessionRef = session;
      this.sessions.set(nativeId, session);
      return nativeId;
    } catch (error) {
      await client?.stop().catch(() => {});
      throw error;
    }
  }

  private async handleMcpMessage(
    session: ClaudeCodeSession | undefined,
    fallbackSnapshot: Snapshot,
    message: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const id = message.id;
    const method = typeof message.method === 'string' ? message.method : '';
    const params = asRecord(message.params);
    const tools = session?.snapshot.tools ?? fallbackSnapshot.tools;

    if (id === undefined || method === 'notifications/initialized') {
      return { mcp_response: {} };
    }

    if (method === 'initialize') {
      return {
        mcp_response: {
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion: '2024-11-05',
            capabilities: { tools: {} },
            serverInfo: { name: 'hi-harness-claude-code', version: '1.0.0' },
          },
        },
      };
    }

    if (method === 'tools/list') {
      return {
        mcp_response: {
          jsonrpc: '2.0',
          id,
          result: {
            tools: tools.map((tool) => ({
              name: tool.name,
              description: tool.description,
              inputSchema: { ...tool.inputSchema, type: 'object' },
            })),
          },
        },
      };
    }

    if (method === 'tools/call') {
      const name = params?.name;
      const args = (params?.arguments ?? {}) as Json;
      if (typeof name !== 'string' || !tools.some((tool) => tool.name === name)) {
        return {
          mcp_response: {
            jsonrpc: '2.0',
            id,
            result: {
              isError: true,
              content: [{ type: 'text', text: `Tool not available for session: ${String(name)}` }],
            },
          },
        };
      }
      const run = session?.run;
      if (!run || run.finished) {
        return {
          mcp_response: {
            jsonrpc: '2.0',
            id,
            result: {
              isError: true,
              content: [{ type: 'text', text: 'No active turn for tool invocation' }],
            },
          },
        };
      }
      const meta = asRecord(params?._meta);
      const nativeToolUseId = meta?.['claudecode/toolUseId'];
      const callId =
        typeof nativeToolUseId === 'string' && nativeToolUseId
          ? nativeToolUseId
          : `cc-mcp-${++session.mcpCallSeq}`;
      run.pendingSdkTools.add(callId);
      run.activity();
      try {
        const value = await run.callTool(name, args, callId);
        return {
          mcp_response: {
            jsonrpc: '2.0',
            id,
            result: {
              content: [{ type: 'text', text: JSON.stringify(value) }],
            },
          },
        };
      } catch (error) {
        return {
          mcp_response: {
            jsonrpc: '2.0',
            id,
            result: {
              isError: true,
              content: [{ type: 'text', text: toolFailureText(error) }],
            },
          },
        };
      } finally {
        run.pendingSdkTools.delete(callId);
        run.activity();
      }
    }

    return {
      mcp_response: {
        jsonrpc: '2.0',
        id,
        result: {},
      },
    };
  }

  private async handleCanUseTool(
    session: ClaudeCodeSession,
    requestId: string,
    request: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const toolName = typeof request.tool_name === 'string' ? request.tool_name : 'tool';
    const rawInput = asRecord(request.input) ?? {};
    const toolUseId =
      typeof request.tool_use_id === 'string' && request.tool_use_id
        ? request.tool_use_id
        : requestId;
    const run = session.run;

    // SDK-mounted tools are authorized by the hi harness host policy inside callTool.
    if (isHhMcpToolName(toolName)) {
      return { behavior: 'allow', updatedInput: rawInput };
    }

    if (toolName === 'AskUserQuestion') {
      return this.handleAskUserQuestion(run, requestId, toolUseId, rawInput);
    }

    if (session.snapshot.permission === 'full') {
      return { behavior: 'allow', updatedInput: rawInput };
    }

    const approvalKind = mapApprovalKind(toolName);
    if (session.allowedKinds.has(approvalKind)) {
      return { behavior: 'allow', updatedInput: rawInput };
    }

    const execution = run?.execution;
    if (!run || !execution || run.finished || run.cancelled) {
      return { behavior: 'deny', message: 'Tool approval is unavailable for this run' };
    }

    const approvalId = toolUseId;
    run.approvals.add(approvalId);
    run.activity();
    try {
      const details: Record<string, Json> = {
        tool: toolName,
        input: rawInput as Json,
        ...(typeof request.blocked_path === 'string' && request.blocked_path
          ? { path: request.blocked_path }
          : {}),
        ...(typeof request.decision_reason === 'string' && request.decision_reason
          ? { reason: request.decision_reason }
          : {}),
      };
      const decision: ApprovalDecision = await execution.approve({
        id: approvalId,
        callId: toolUseId,
        source: 'native',
        scope: 'run',
        continuation: 'same-run',
        kind: approvalKind,
        details,
      });
      if (run.finished || run.cancelled) {
        return { behavior: 'deny', message: 'Run cancelled' };
      }
      if (decision === 'allow-session') {
        session.allowedKinds.add(approvalKind);
        return { behavior: 'allow', updatedInput: rawInput };
      }
      if (decision === 'allow') {
        return { behavior: 'allow', updatedInput: rawInput };
      }
      return { behavior: 'deny', message: 'User denied tool execution' };
    } finally {
      run.approvals.delete(approvalId);
      run.activity();
    }
  }

  private async handleAskUserQuestion(
    run: ActiveTurn | undefined,
    requestId: string,
    toolUseId: string,
    rawInput: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const execution = run?.execution;
    if (!run || !execution || run.finished || run.cancelled) {
      return { behavior: 'deny', message: 'User input is unavailable for this run' };
    }
    const rawQuestions = Array.isArray(rawInput.questions) ? rawInput.questions : [];
    const mapped: UserInputQuestion[] = [];
    const idToQuestion = new Map<string, string>();
    for (let i = 0; i < rawQuestions.length; i++) {
      const item = asRecord(rawQuestions[i]);
      const question = typeof item?.question === 'string' ? item.question : '';
      if (!question) continue;
      const qId = `q_${i}`;
      idToQuestion.set(qId, question);
      const header =
        typeof item?.header === 'string' && item.header.trim() ? item.header.trim() : 'Question';
      const options = Array.isArray(item?.options)
        ? item.options
            .map((opt) => {
              const rec = asRecord(opt);
              if (typeof rec?.label !== 'string' || !rec.label) return undefined;
              return {
                label: rec.label,
                description: typeof rec.description === 'string' ? rec.description : '',
              };
            })
            .filter((opt): opt is { label: string; description: string } => opt !== undefined)
        : null;
      mapped.push({
        id: qId,
        header,
        question,
        ...(options && options.length ? { options } : { options: null }),
      });
    }
    if (!mapped.length) {
      return { behavior: 'allow', updatedInput: rawInput };
    }

    run.userInputs.add(requestId);
    run.activity();
    try {
      const reply = await execution.requestUserInput({
        id: requestId,
        callId: toolUseId,
        questions: mapped,
      });
      if (run.finished || run.cancelled) {
        return { behavior: 'deny', message: 'Run cancelled' };
      }
      const answers: Record<string, string> = {};
      for (const [qId, questionText] of idToQuestion) {
        const chosen = reply[qId]?.answers;
        if (Array.isArray(chosen) && chosen.length) {
          answers[questionText] = chosen.join(', ');
        }
      }
      return {
        behavior: 'allow',
        updatedInput: { ...rawInput, answers },
      };
    } catch (error) {
      if (error instanceof UserInputDeniedError) {
        return { behavior: 'deny', message: error.message };
      }
      return {
        behavior: 'deny',
        message: error instanceof Error ? error.message : 'User input failed',
      };
    } finally {
      run.userInputs.delete(requestId);
      run.activity();
    }
  }

  async setSystemPrompt(nativeId: string, systemPrompt: string): Promise<void> {
    const session = this.sessions.get(nativeId);
    if (!session) throw new Error('Native session not found');
    if (session.quarantined) throw new Error('Claude Code session retired after cancellation');
    if (session.run) throw new Error('Claude Code session busy');
    const nextSnapshot: Snapshot = { ...session.snapshot, systemPrompt };
    if (session.activeSystemPrompt === systemPrompt && session.client.alive) {
      session.snapshot = nextSnapshot;
      return;
    }
    const persisted = session.persisted;
    const allowedKinds = new Set(session.allowedKinds);
    await this.close(nativeId);
    await this.track(this.open(persisted ? 'resume' : 'create', nativeId, nextSnapshot));
    const reopened = this.sessions.get(nativeId);
    if (reopened) {
      for (const kind of allowedKinds) reopened.allowedKinds.add(kind);
    }
  }

  setModel(nativeId: string, model?: ModelSelection): void {
    const session = this.sessions.get(nativeId);
    if (!session) throw new Error('Native session not found');
    if (session.quarantined) throw new Error('Claude Code session retired after cancellation');
    if (model) session.snapshot.model = model;
    else delete session.snapshot.model;
  }

  async run(
    nativeId: string,
    input: string,
    callTool: ToolInvoker,
    signal?: AbortSignal,
    execution?: DriverExecution,
    inputBlocks?: PromptInputBlocks,
  ): Promise<RunResult> {
    let session = this.sessions.get(nativeId);
    if (!session) throw new Error('Native session not bound');
    if (session.quarantined) throw new Error('Claude Code session retired after cancellation');
    if (session.run) throw new Error('Claude Code session busy');
    if (!session.client.alive) throw new ClaudeTransportError('runtime_connection_lost');
    signal?.throwIfAborted();

    const targetEffort = session.snapshot.model?.reasoningEffort;
    if (targetEffort !== session.activeEffort) {
      const persisted = session.persisted;
      const allowedKinds = new Set(session.allowedKinds);
      const snapshot = session.snapshot;
      await this.close(nativeId);
      await this.track(this.open(persisted ? 'resume' : 'create', nativeId, snapshot));
      session = this.sessions.get(nativeId);
      if (!session) throw new Error('Native session not bound');
      for (const kind of allowedKinds) session.allowedKinds.add(kind);
    }

    const activeSession = session;
    const idleTimeoutMs = this.options.timeoutMs ?? defaultIdleTimeoutMs;
    const cancelTimeoutMs = Math.min(
      this.options.timeoutMs ?? maxCancelTimeoutMs,
      maxCancelTimeoutMs,
    );
    let idleTimer: ReturnType<typeof setTimeout> | undefined;
    let cancelTimer: ReturnType<typeof setTimeout> | undefined;
    let accumulatedText = '';
    let currentMessageId = '';
    let dispatched = false;
    const streamedMessageIds = new Set<string>();
    const activeNativeTools = new Map<string, { name: string }>();

    let resolveResult!: (message: ClaudeStreamMessage) => void;
    let rejectResult!: (error: Error) => void;
    const turnDone = new Promise<ClaudeStreamMessage>((resolve, reject) => {
      resolveResult = resolve;
      rejectResult = reject;
    });
    // Observe early rejections (e.g., process exit during pre-turn setup) before `await turnDone` is reached.
    turnDone.catch(() => {});

    const run: ActiveTurn = {
      id: randomUUID(),
      cancelled: false,
      finished: false,
      retrying: false,
      approvals: new Set(),
      userInputs: new Set(),
      pendingSdkTools: new Set(),
      callTool,
      ...(execution ? { execution } : {}),
      activity() {
        clearTimeout(idleTimer);
        if (
          !run.finished &&
          (run.cancelled ||
            (run.approvals.size === 0 &&
              run.userInputs.size === 0 &&
              run.pendingSdkTools.size === 0))
        ) {
          idleTimer = setTimeout(() => {
            activeSession.quarantined = true;
            void activeSession.client.stop('runtime_timeout').catch(() => {});
          }, idleTimeoutMs);
        }
      },
      requestAbort() {
        if (run.finished || run.cancelled) return;
        run.cancelled = true;
        for (const id of run.approvals) execution?.expireApproval(id);
        for (const id of run.userInputs) execution?.expireUserInput(id);
        run.activity();
        cancelTimer = setTimeout(() => {
          if (run.finished) return;
          activeSession.quarantined = true;
          void activeSession.client.stop('runtime_timeout').catch(() => {});
        }, cancelTimeoutMs);
        void activeSession.client.request('interrupt', {}, cancelTimeoutMs).catch(() => {});
      },
      settle(message: ClaudeStreamMessage) {
        if (run.finished) return;
        resolveResult(message);
      },
      fail(error: Error) {
        if (run.finished) return;
        rejectResult(error);
      },
    };
    activeSession.run = run;

    let cancelSetupAbort: (() => void) | undefined;
    const onAbort = () => {
      if (!dispatched) {
        run.cancelled = true;
        cancelSetupAbort?.();
        return;
      }
      run.requestAbort();
    };
    signal?.addEventListener('abort', onAbort, { once: true });

    const clearRetrying = () => {
      if (!run.retrying) return;
      run.retrying = false;
      execution?.emit({ type: 'run.retrying', active: false });
    };

    activeSession.client.onExit = (error) => {
      run.fail(error);
    };

    activeSession.client.onMessage = (message) => {
      if (run.finished) return;
      run.activity();

      if (message.type === 'system') {
        if (
          message.subtype === 'init' &&
          typeof message.session_id === 'string' &&
          message.session_id
        ) {
          activeSession.persisted = true;
        } else if (message.subtype === 'compact_boundary') {
          execution?.emit({ type: 'context.compacted' });
        } else if (message.subtype === 'api_retry') {
          if (!run.retrying) {
            run.retrying = true;
            execution?.emit({ type: 'run.retrying', active: true });
          }
        }
        return;
      }

      if (message.type === 'stream_event' && !message.parent_tool_use_id) {
        clearRetrying();
        const event = asRecord(message.event);
        if (!event) return;
        if (event.type === 'message_start') {
          const inner = asRecord(event.message);
          currentMessageId = typeof inner?.id === 'string' && inner.id ? inner.id : randomUUID();
          const usage = extractUsage(inner?.usage);
          if (usage) execution?.emit({ type: 'usage.updated', usage });
        } else if (event.type === 'content_block_delta') {
          const delta = asRecord(event.delta);
          if (delta?.type === 'text_delta' && typeof delta.text === 'string' && delta.text) {
            const msgId = currentMessageId || 'msg';
            streamedMessageIds.add(msgId);
            accumulatedText += delta.text;
            execution?.emit({
              type: 'text.delta',
              itemId: `${run.id}:${msgId}`,
              text: delta.text,
            });
          }
        } else if (event.type === 'message_delta') {
          const usage = extractUsage(event.usage);
          if (usage) execution?.emit({ type: 'usage.updated', usage });
        }
        return;
      }

      if (message.type === 'assistant' && !message.parent_tool_use_id) {
        clearRetrying();
        const inner = asRecord(message.message);
        const msgId = typeof inner?.id === 'string' && inner.id ? inner.id : 'msg';
        const content = Array.isArray(inner?.content) ? inner.content : [];
        for (const rawBlock of content) {
          const block = asRecord(rawBlock);
          if (!block) continue;
          if (block.type === 'text' && typeof block.text === 'string' && block.text) {
            if (!streamedMessageIds.has(msgId)) {
              accumulatedText += block.text;
              execution?.emit({
                type: 'text.delta',
                itemId: `${run.id}:${msgId}`,
                text: block.text,
              });
            }
          } else if (block.type === 'tool_use') {
            const name = typeof block.name === 'string' ? block.name : 'tool';
            const callId = typeof block.id === 'string' ? block.id : '';
            if (!callId || isHhMcpToolName(name) || activeNativeTools.has(callId)) continue;
            activeNativeTools.set(callId, { name });
            execution?.emit({
              type: 'tool.started',
              callId,
              name,
              source: 'native',
              ...optional('input', traceText(block.input)),
            });
          }
        }
        const usage = extractUsage(inner?.usage);
        if (usage) execution?.emit({ type: 'usage.updated', usage });
        return;
      }

      if (message.type === 'user' && !message.parent_tool_use_id) {
        const inner = asRecord(message.message);
        const content = Array.isArray(inner?.content) ? inner.content : [];
        for (const rawBlock of content) {
          const block = asRecord(rawBlock);
          if (!block || block.type !== 'tool_result') continue;
          const callId = typeof block.tool_use_id === 'string' ? block.tool_use_id : '';
          const tracked = activeNativeTools.get(callId);
          if (!tracked) continue;
          activeNativeTools.delete(callId);
          execution?.emit({
            type: 'tool.completed',
            callId,
            name: tracked.name,
            source: 'native',
            failed: block.is_error === true,
            ...optional('output', extractToolResultText(block.content)),
          });
        }
        return;
      }

      if (message.type === 'result') {
        clearRetrying();
        activeSession.persisted = true;
        const usage = extractUsage(message.usage);
        if (usage) execution?.emit({ type: 'usage.updated', usage });
        run.settle(message);
      }
    };

    try {
      if (signal?.aborted || run.cancelled) {
        run.cancelled = true;
        return { nativeId: run.id, status: 'cancelled', text: '' };
      }

      const setup = async () => {
        const targetModelId = activeSession.snapshot.model?.id ?? this.options.model;
        if (targetModelId !== activeSession.activeModelId) {
          if (
            targetModelId !== undefined ||
            (activeSession.activeModelId !== undefined && activeSession.activeModelId !== 'default')
          ) {
            await activeSession.client.request(
              'set_model',
              { model: targetModelId ?? 'default' },
              15_000,
            );
          }
          if (targetModelId === undefined) delete activeSession.activeModelId;
          else activeSession.activeModelId = targetModelId;
        }

        const targetPermission = activeSession.snapshot.permission;
        if (targetPermission !== activeSession.activePermission) {
          if (targetPermission) {
            await applyPermissionMode(activeSession.client, targetPermission);
          } else {
            await activeSession.client.request(
              'set_permission_mode',
              { mode: activeSession.initialPermissionMode },
              15_000,
            );
          }
          if (targetPermission === undefined) delete activeSession.activePermission;
          else activeSession.activePermission = targetPermission;
        }
      };

      if (signal) {
        const setupAbortPromise = new Promise<never>((_, reject) => {
          cancelSetupAbort = () => reject(new Error('Run aborted before dispatch'));
        });
        setupAbortPromise.catch(() => {});
        try {
          await Promise.race([setup(), setupAbortPromise]);
        } finally {
          cancelSetupAbort = undefined;
        }
      } else {
        await setup();
      }

      if (signal?.aborted || run.cancelled) {
        run.cancelled = true;
        return { nativeId: run.id, status: 'cancelled', text: '' };
      }

      dispatched = true;
      execution?.admitted(run.id);
      execution?.started(run.id);
      run.activity();
      activeSession.client.sendUserMessage(buildUserContent(input, inputBlocks), nativeId);
      const resultMessage = await turnDone;

      const resultText =
        typeof resultMessage.result === 'string' && resultMessage.result
          ? resultMessage.result
          : '';
      const finalText = accumulatedText || resultText;

      if (run.cancelled) {
        return { nativeId: run.id, status: 'cancelled', text: finalText };
      }

      if (!resultMessage.is_error && resultMessage.subtype === 'success') {
        if (!accumulatedText && resultText) {
          execution?.emit({
            type: 'text.delta',
            itemId: `${run.id}:result`,
            text: resultText,
          });
        }
        return { nativeId: run.id, status: 'completed', text: finalText };
      }

      const errorText = extractResultErrorText(resultMessage);
      return {
        nativeId: run.id,
        status: 'failed',
        text: finalText,
        failureReason: mapFailureReason(
          errorText,
          typeof resultMessage.api_error_status === 'number'
            ? resultMessage.api_error_status
            : undefined,
          resultMessage.subtype,
        ),
        ...optional('failureDetails', traceText(errorText)),
      };
    } catch (error) {
      const finalText = accumulatedText;
      if (run.cancelled) {
        return { nativeId: run.id, status: 'cancelled', text: finalText };
      }
      if (error instanceof ClaudeTransportError) {
        return {
          nativeId: run.id,
          status: dispatched ? 'unknown' : 'failed',
          text: finalText,
          failureReason: error.reason,
          ...optional('failureDetails', traceText(error.message)),
        };
      }
      return {
        nativeId: run.id,
        status: 'failed',
        text: finalText,
        failureReason: mapFailureReason(error),
        ...optional(
          'failureDetails',
          traceText(error instanceof Error ? error.message : String(error)),
        ),
      };
    } finally {
      run.finished = true;
      clearRetrying();
      clearTimeout(idleTimer);
      clearTimeout(cancelTimer);
      for (const id of run.approvals) execution?.expireApproval(id);
      for (const id of run.userInputs) execution?.expireUserInput(id);
      signal?.removeEventListener('abort', onAbort);
      delete activeSession.client.onMessage;
      delete activeSession.client.onExit;
      delete activeSession.run;
      if (activeSession.quarantined || !activeSession.client.alive) {
        this.sessions.delete(nativeId);
        await activeSession.client.stop().catch(() => {});
      }
    }
  }

  async interrupt(nativeId: string, runId: string): Promise<void> {
    const session = this.sessions.get(nativeId);
    if (!session || session.run?.id !== runId || session.run.finished) {
      throw new Error('Claude Code run is no longer active');
    }
    session.run.requestAbort();
  }

  async close(nativeId: string): Promise<void> {
    const session = this.sessions.get(nativeId);
    if (!session) return;
    this.sessions.delete(nativeId);
    await session.client.stop().catch(() => {});
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    try {
      await Promise.allSettled([
        ...this.starting,
        ...(this.probing ? [this.probing] : []),
        ...(this.modelDiscovering ? [this.modelDiscovering] : []),
      ]);
      await Promise.all(Array.from(this.sessions.keys(), (id) => this.close(id)));
    } finally {
      await this.options.shellEnvironment?.dispose();
    }
  }
}
