import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import type { RunFailureReason } from '@hi-harness/harness-adapter/driver';

export class ClaudeControlError extends Error {
  constructor(
    message: string,
    readonly errorCode?: string,
  ) {
    super(message);
    this.name = 'ClaudeControlError';
  }
}

export class ClaudeTransportError extends Error {
  constructor(
    readonly reason: RunFailureReason,
    message?: string,
  ) {
    super(message ?? reason);
    this.name = 'ClaudeTransportError';
  }
}

export interface ClaudeInitializeModel {
  value?: string;
  resolvedModel?: string;
  displayName?: string;
  description?: string;
  supportsEffort?: boolean;
  supportedEffortLevels?: readonly string[];
}

export interface ClaudeInitializeAccount {
  email?: string;
  organizationId?: string;
  subscriptionType?: string;
  tokenSource?: string;
  apiKeySource?: string;
  apiProvider?: string;
}

export interface ClaudeInitializeResponse {
  claude_code_version?: string;
  current_permission_mode?: string;
  models?: readonly ClaudeInitializeModel[];
  account?: ClaudeInitializeAccount;
  capabilities?: readonly string[];
}

export interface ClaudeStreamMessage {
  type: string;
  subtype?: string;
  session_id?: string;
  request_id?: string;
  request?: Record<string, unknown>;
  response?: Record<string, unknown>;
  event?: Record<string, unknown>;
  message?: Record<string, unknown>;
  parent_tool_use_id?: string | null;
  result?: unknown;
  is_error?: boolean;
  errors?: readonly unknown[];
  api_error_status?: number;
  stop_reason?: string | null;
  usage?: Record<string, unknown>;
  [key: string]: unknown;
}

export interface ClaudeClientStartOptions {
  command: string;
  args: readonly string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  handshakeTimeoutMs: number;
  sdkMcpServers?: readonly string[];
  onControlRequest?: (
    requestId: string,
    request: Record<string, unknown>,
  ) => Promise<Record<string, unknown>>;
}

interface PendingControlRequest {
  resolve(value: Record<string, unknown>): void;
  reject(error: Error): void;
  timer?: ReturnType<typeof setTimeout>;
}

const maxStderrChars = 4096;

function extractStartupError(message: ClaudeStreamMessage): string | undefined {
  if (message.type !== 'result' || !message.is_error) return undefined;
  if (Array.isArray(message.errors)) {
    const first = message.errors.find((entry) => typeof entry === 'string' && entry.trim());
    if (typeof first === 'string') return first.trim();
  }
  if (typeof message.result === 'string' && message.result.trim()) return message.result.trim();
  return undefined;
}

/** Bidirectional NDJSON stdio client for Claude Code's stream-json control protocol. */
export class ClaudeCodeClient {
  onMessage?: (message: ClaudeStreamMessage) => void;
  onControlRequest?: (
    requestId: string,
    request: Record<string, unknown>,
  ) => Promise<Record<string, unknown>>;
  onExit?: (error: ClaudeTransportError) => void;

  private readonly pending = new Map<string, PendingControlRequest>();
  private buffer = '';
  private stderrText = '';
  private startupError?: string;
  private closed = false;
  private stopping = false;
  private readonly exitPromise: Promise<void>;

  private constructor(
    private readonly child: ChildProcessWithoutNullStreams,
    onControlRequest?: ClaudeClientStartOptions['onControlRequest'],
  ) {
    if (onControlRequest) this.onControlRequest = onControlRequest;

    this.exitPromise = new Promise<void>((resolve) => {
      const finish = (reason: RunFailureReason, detail: string) => {
        if (this.closed) return;
        this.closed = true;
        const message = this.startupError || detail;
        const error = new ClaudeTransportError(reason, message);
        this.rejectAll(error);
        this.onExit?.(error);
        resolve();
      };

      child.once('error', (error) => {
        finish('runtime_connection_lost', `Failed to launch Claude Code CLI: ${error.message}`);
      });

      child.once('exit', (code, signal) => {
        const detail = this.stderrText.trim()
          ? `Claude Code CLI exited (${code ?? signal ?? 'unknown'}): ${this.stderrText.trim()}`
          : `Claude Code CLI exited (${code ?? signal ?? 'unknown'})`;
        finish('runtime_connection_lost', detail);
      });

      child.stdin.on('error', (error) => {
        if (this.stopping || this.closed) return;
        finish('runtime_connection_lost', `Claude Code stdin error: ${error.message}`);
      });
    });

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => this.consume(chunk));

    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk: string) => {
      if (this.stderrText.length >= maxStderrChars) return;
      this.stderrText = (this.stderrText + chunk).slice(0, maxStderrChars);
    });
  }

  get alive(): boolean {
    return !this.closed && this.child.exitCode === null && !this.child.killed;
  }

  static async start(
    options: ClaudeClientStartOptions,
  ): Promise<{ client: ClaudeCodeClient; info: ClaudeInitializeResponse }> {
    const child = spawn(options.command, [...options.args], {
      cwd: options.cwd,
      env: options.env,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    const client = new ClaudeCodeClient(child, options.onControlRequest);
    try {
      const payload: Record<string, unknown> = options.sdkMcpServers?.length
        ? { sdkMcpServers: [...options.sdkMcpServers] }
        : {};
      const info = (await client.request(
        'initialize',
        payload,
        options.handshakeTimeoutMs,
      )) as ClaudeInitializeResponse;
      return { client, info };
    } catch (error) {
      await client.stop().catch(() => {});
      throw error;
    }
  }

  private consume(chunk: string): void {
    this.buffer += chunk;
    for (let nl = this.buffer.indexOf('\n'); nl >= 0; nl = this.buffer.indexOf('\n')) {
      const line = this.buffer.slice(0, nl).trim();
      this.buffer = this.buffer.slice(nl + 1);
      if (!line) continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        continue;
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
      this.handleMessage(parsed as ClaudeStreamMessage);
    }
  }

  private handleMessage(message: ClaudeStreamMessage): void {
    if (message.type === 'control_response' && message.response) {
      const response = message.response;
      const requestId = typeof response.request_id === 'string' ? response.request_id : '';
      const entry = this.pending.get(requestId);
      if (!entry) return;
      this.pending.delete(requestId);
      if (entry.timer) clearTimeout(entry.timer);
      if (response.subtype === 'error') {
        const errorMessage =
          typeof response.error === 'string' && response.error
            ? response.error
            : 'Claude Code control request failed';
        const errorCode = typeof response.error_code === 'string' ? response.error_code : undefined;
        entry.reject(new ClaudeControlError(errorMessage, errorCode));
        return;
      }
      const body =
        response.response &&
        typeof response.response === 'object' &&
        !Array.isArray(response.response)
          ? (response.response as Record<string, unknown>)
          : {};
      entry.resolve(body);
      return;
    }

    if (
      message.type === 'control_request' &&
      typeof message.request_id === 'string' &&
      message.request &&
      typeof message.request === 'object' &&
      !Array.isArray(message.request)
    ) {
      const requestId = message.request_id;
      const request = message.request;
      const handler = this.onControlRequest;
      if (!handler) {
        this.respondControlError(requestId, 'No control handler bound');
        return;
      }
      void handler(requestId, request).then(
        (response) => {
          this.respondControl(requestId, response);
        },
        (error) => {
          this.respondControlError(
            requestId,
            error instanceof Error ? error.message : String(error),
          );
        },
      );
      return;
    }

    const startupErr = extractStartupError(message);
    if (startupErr && !this.startupError) {
      this.startupError = startupErr;
    }

    this.onMessage?.(message);
  }

  private writeLine(payload: Record<string, unknown>): void {
    if (!this.alive || this.child.stdin.destroyed) {
      throw new ClaudeTransportError('runtime_connection_lost', 'Claude Code process is closed');
    }
    this.child.stdin.write(JSON.stringify(payload) + '\n');
  }

  request(
    subtype: string,
    payload: Record<string, unknown> = {},
    timeoutMs = 30_000,
  ): Promise<Record<string, unknown>> {
    if (!this.alive) {
      return Promise.reject(
        new ClaudeTransportError('runtime_connection_lost', 'Claude Code process is closed'),
      );
    }
    const requestId = randomUUID();
    return new Promise<Record<string, unknown>>((resolve, reject) => {
      const entry: PendingControlRequest = { resolve, reject };
      if (timeoutMs > 0) {
        entry.timer = setTimeout(() => {
          if (!this.pending.delete(requestId)) return;
          reject(
            new ClaudeTransportError(
              'runtime_timeout',
              `Claude Code control request timed out: ${subtype}`,
            ),
          );
        }, timeoutMs);
      }
      this.pending.set(requestId, entry);
      try {
        this.writeLine({
          type: 'control_request',
          request_id: requestId,
          request: { subtype, ...payload },
        });
      } catch (error) {
        this.pending.delete(requestId);
        if (entry.timer) clearTimeout(entry.timer);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  respondControl(requestId: string, response: Record<string, unknown>): void {
    if (!this.alive || this.child.stdin.destroyed) return;
    try {
      this.writeLine({
        type: 'control_response',
        response: {
          subtype: 'success',
          request_id: requestId,
          response,
        },
      });
    } catch {
      // Transport closure is reported through the exit listener.
    }
  }

  respondControlError(requestId: string, error: string): void {
    if (!this.alive || this.child.stdin.destroyed) return;
    try {
      this.writeLine({
        type: 'control_response',
        response: {
          subtype: 'error',
          request_id: requestId,
          error,
        },
      });
    } catch {
      // Transport closure is reported through the exit listener.
    }
  }

  sendUserMessage(content: string | readonly Record<string, unknown>[], sessionId?: string): void {
    this.writeLine({
      type: 'user',
      message: {
        role: 'user',
        content,
      },
      ...(sessionId ? { session_id: sessionId } : {}),
    });
  }

  private rejectAll(error: Error): void {
    for (const [id, entry] of this.pending) {
      this.pending.delete(id);
      if (entry.timer) clearTimeout(entry.timer);
      entry.reject(error);
    }
  }

  async stop(reason: RunFailureReason = 'runtime_connection_lost'): Promise<void> {
    if (this.closed) {
      await this.exitPromise;
      return;
    }
    this.stopping = true;
    this.rejectAll(new ClaudeTransportError(reason, `Claude Code stopped (${reason})`));
    try {
      if (!this.child.stdin.destroyed) this.child.stdin.end();
    } catch {
      // Ignore stdin close races during shutdown.
    }

    const exitedCleanly = await Promise.race([
      this.exitPromise.then(() => true),
      new Promise<boolean>((resolve) => {
        setTimeout(() => resolve(false), 1_500).unref();
      }),
    ]);
    if (!exitedCleanly && this.child.exitCode === null) {
      try {
        this.child.kill('SIGTERM');
      } catch {
        // Process already exited.
      }
      const exitedTerm = await Promise.race([
        this.exitPromise.then(() => true),
        new Promise<boolean>((resolve) => {
          setTimeout(() => resolve(false), 1_500).unref();
        }),
      ]);
      if (!exitedTerm && this.child.exitCode === null) {
        try {
          this.child.kill('SIGKILL');
        } catch {
          // Process already exited.
        }
      }
    }
    await this.exitPromise;
  }
}
