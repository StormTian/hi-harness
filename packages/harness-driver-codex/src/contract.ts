import type {
  CustomModel,
  ShellEnvironment,
  Json,
  Extension,
  Observation,
  NativeSessionBindings,
  Snapshot,
} from '@hi-harness/harness-adapter/driver';
import type { HistoryMetadata } from '@hi-harness/harness-adapter/driver';
export interface CodexHistoryIdentity extends HistoryMetadata {
  id: string;
  name?: string | null | undefined;
  preview?: string | undefined;
  cwd?: string | undefined;
  updatedAt: number;
}

export type ChatgptLogin = {
  accessToken: string;
  chatgptAccountId: string;
  chatgptPlanType?: string;
};

/** Startup milestones only. Native payloads and output text stay in the transport. */
export type CodexStartupEvent = {
  phase:
    | 'process_spawned'
    | 'initialize_written'
    | 'initialize_reply'
    | 'initialized_sent'
    | 'login_read_started'
    | 'login_read_finished'
    | 'login_attach_started'
    | 'login_attach_finished'
    | 'driver_ready'
    | 'driver_failed'
    | 'transport_closed'
    | 'process_exited';
  outcome?:
    | 'available'
    | 'absent'
    | 'accepted'
    | 'deadline'
    | 'rejected'
    | 'failed'
    | 'spawn_error'
    | 'stdin_error'
    | 'invalid_frame'
    | 'process_exit'
    | 'host_close';
  pid?: number;
  exitCode?: number | null;
  signal?: NodeJS.Signals | null;
  stdoutBytes?: number;
  stderrBytes?: number;
  transportGeneration?: number;
  transportElapsedMs?: number;
  version?: string;
};

export interface CodexOptions {
  excludeHistory?: (item: CodexHistoryIdentity) => boolean;
  /** Host-only transient inference; never writes a durable conversation. */
  ephemeral?: boolean;
  /** Suppress configured native MCP servers when opening an isolated thread. */
  disableMcpServers?: boolean;
  /** Attach an existing thread without changing its instructions, tools, model, cwd or permissions. */
  preserveNativeSession?: boolean;
  /** Persisted native source marker for sessions created by this host. */
  threadSource?: string;
  customModels?: readonly CustomModel[];
  cwd: string;
  command?: string;
  commandArgs?: readonly string[];
  env?: Record<string, string | undefined>;
  /** Shell-only values applied over RPC when creating/resuming a session, never CLI arguments. */
  shellEnvironment?: ShellEnvironment;
  /** Current external access token, read by the host without storing a refresh token. */
  readChatgptLogin?: () => Promise<ChatgptLogin | undefined>;
  model?: string;
  modelProvider?: string;
  timeoutMs?: number;
  /** Defaults to on-request so the host can handle native approval prompts. */
  approvalPolicy?: 'never' | 'on-request' | 'on-failure' | 'untrusted';
  sandbox?: 'read-only' | 'workspace-write' | 'danger-full-access';
  /** Permit command networking while preserving the selected filesystem sandbox. Default true. */
  networkAccess?: boolean;
  /** Host-owned, scoped app grants. The driver never persists or creates a grant. */
  computerUseAllowed?: (app: {
    server: string;
    appId: string;
    appName: string;
  }) => Promise<boolean>;
  onModelDiscovery?: (timing: { readyMs: number; rpcMs: number; pages: number }) => void;
  /** Host notification that this connection can no longer be used. */
  onConnectionLost?: () => void;
  /** Reopen the transport in place and attach owned durable threads before their next turn. */
  reconnectOnDisconnect?: boolean;
  onConnectionRestored?: () => void;
  onStartup?: (event: CodexStartupEvent) => void;
  /** Per-process `-c key=value` overrides; values are TOML literals. Leaves config.toml untouched. */
  config?: Readonly<Record<string, string | number | boolean>>;
}

export interface CodexHookInput {
  hook_event_name: 'SessionStart' | 'UserPromptSubmit' | 'Stop';
  session_id: string;
  source?: 'startup' | 'resume' | 'fork' | 'compact' | 'clear';
}
export interface CodexPlugin {
  serveStdio(): void;
  handleHook(input: CodexHookInput): Promise<Record<string, Json>>;
  dispose(): Promise<void>;
}

export interface CodexPluginInput {
  extension: Extension;
  observation?: Observation | undefined;
  bindings?: NativeSessionBindings | undefined;
  listTools?: (() => Promise<Snapshot['tools']>) | undefined;
}

export type HarnessConfiguration = CodexOptions;
export interface PluginOptions {
  codex: CodexPluginInput;
}
export interface PluginResults {
  codex: CodexPlugin;
}
