import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createInterface } from 'node:readline';
import { ChannelError } from '@hi-harness/contracts';
import { buildRequestReply, classifyIncomingMessage, type OutgoingReply } from './jsonrpc.js';
import { mapJsonRpcErrorToChannelError } from './tool-policy.js';
import type {
  JsonRpcNotification,
  JsonRpcRequest,
  JsonRpcResponse,
  McpTransport,
  McpTransportConfig,
} from './types.js';

type StdioConfig = Extract<McpTransportConfig, { type: 'stdio' }>;

export interface StdioTransportOptions {
  readonly config: StdioConfig;
  readonly resolveEnv?: (signal: AbortSignal) => Promise<Record<string, string>>;
  readonly onDisconnect?: () => void;
  readonly onNotification?: (method: string, params: unknown) => void;
}

const BASE_ENV_KEYS = [
  'PATH',
  'HOME',
  'TMPDIR',
  'TEMP',
  'TMP',
  'LANG',
  'LC_ALL',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'NO_PROXY',
  'http_proxy',
  'https_proxy',
  'no_proxy',
] as const;

const WIN32_ENV_KEYS = ['SystemRoot', 'COMSPEC', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA'] as const;

function minimalHostEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const key of BASE_ENV_KEYS) {
    if (process.env[key] !== undefined) env[key] = process.env[key];
  }
  if (process.platform === 'win32') {
    for (const key of WIN32_ENV_KEYS) {
      if (process.env[key] !== undefined) env[key] = process.env[key];
    }
  }
  return env;
}

/** Local MCP Stdio transport with allowlisted host environment and bounded shutdown. */
export class StdioTransport implements McpTransport {
  private child: ChildProcessWithoutNullStreams | undefined;
  private exitPromise: Promise<void> | undefined;
  private readonly pending = new Map<
    number,
    {
      resolve: (value: unknown) => void;
      reject: (error: unknown) => void;
      writeOperation?: boolean;
    }
  >();
  private nextId = 1;
  private closed = false;
  private diagnostic = '';

  constructor(private readonly options: StdioTransportOptions) {}

  async start(signal: AbortSignal): Promise<void> {
    if (this.closed) throw new ChannelError('unavailable');
    signal.throwIfAborted();
    const secretEnv = this.options.resolveEnv ? await this.options.resolveEnv(signal) : {};
    signal.throwIfAborted();

    const env: NodeJS.ProcessEnv = {
      ...minimalHostEnv(),
      ...(this.options.config.env ?? {}),
      ...secretEnv,
    };

    const child = spawn(this.options.config.command, this.options.config.args ?? [], {
      cwd: this.options.config.cwd,
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.child = child;

    const spawned = new Promise<void>((resolve, reject) => {
      child.once('spawn', () => resolve());
      child.once('error', () => reject(new ChannelError('unavailable')));
    });

    this.exitPromise = new Promise<void>((resolve) => {
      const finish = () => {
        this.rejectAllPending();
        if (!this.closed) this.options.onDisconnect?.();
        resolve();
      };
      child.stdin.on('error', () => {
        // A server can close the pipe asynchronously after write() returns.
        this.rejectAllPending();
        if (!this.closed) this.options.onDisconnect?.();
      });
      child.once('close', finish);
      child.once('error', finish);
    });

    const stdoutReader = createInterface({ input: child.stdout, crlfDelay: Infinity });
    stdoutReader.on('line', (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      let msg: JsonRpcResponse;
      try {
        msg = JSON.parse(trimmed) as JsonRpcResponse;
      } catch {
        return;
      }
      if (!msg || typeof msg !== 'object') return;
      this.handleMessage(msg);
    });

    const stderrReader = createInterface({ input: child.stderr, crlfDelay: Infinity });
    stderrReader.on('line', (line) => {
      // Keep bounded diagnostics in memory only; never surface raw stderr to models.
      this.diagnostic = (this.diagnostic + line + '\n').slice(-32_768);
    });

    const onAbort = () => {
      void this.close();
    };
    signal.addEventListener('abort', onAbort, { once: true });
    try {
      await spawned;
    } finally {
      signal.removeEventListener('abort', onAbort);
    }
  }

  private handleMessage(msg: JsonRpcResponse): void {
    const incoming = classifyIncomingMessage(msg);
    if (incoming.kind === 'notification') {
      this.options.onNotification?.(incoming.method, incoming.params);
      return;
    }
    if (incoming.kind === 'request') {
      try {
        this.writeLine(buildRequestReply(incoming.id, incoming.method));
      } catch {
        // A closed pipe cannot be answered.
      }
      return;
    }
    if (incoming.kind !== 'response' || typeof incoming.id !== 'number') return;
    const waiter = this.pending.get(incoming.id);
    if (!waiter) return;
    this.pending.delete(incoming.id);
    const response = incoming.message;
    if (response.error) {
      waiter.reject(
        mapJsonRpcErrorToChannelError(
          response.error.code,
          response.error.message,
          waiter.writeOperation,
        ),
      );
      return;
    }
    waiter.resolve(response.result);
  }

  private rejectAllPending(): void {
    for (const [id, waiter] of this.pending) {
      this.pending.delete(id);
      waiter.reject(new ChannelError(waiter.writeOperation ? 'unknown_outcome' : 'unavailable'));
    }
  }

  private writeLine(
    payload: JsonRpcRequest | JsonRpcNotification | OutgoingReply,
    writeOperation?: boolean,
  ): void {
    if (this.closed || !this.child || this.child.exitCode !== null || this.child.killed) {
      throw new ChannelError(writeOperation ? 'unknown_outcome' : 'unavailable');
    }
    const line = JSON.stringify(payload) + '\n';
    try {
      this.child.stdin.write(line);
    } catch {
      throw new ChannelError(writeOperation ? 'unknown_outcome' : 'unavailable');
    }
  }

  async request(
    method: string,
    params: Record<string, unknown> | undefined,
    options: { signal: AbortSignal; writeOperation?: boolean },
  ): Promise<unknown> {
    if (this.closed || !this.child || this.child.exitCode !== null) {
      throw new ChannelError('unavailable');
    }
    options.signal.throwIfAborted();
    const id = this.nextId++;
    const payload: JsonRpcRequest = {
      jsonrpc: '2.0',
      id,
      method,
      ...(params !== undefined ? { params } : {}),
    };
    return new Promise<unknown>((resolve, reject) => {
      const onAbort = () => {
        if (!this.pending.delete(id)) return;
        reject(new ChannelError(options.writeOperation ? 'unknown_outcome' : 'unavailable'));
      };
      options.signal.addEventListener('abort', onAbort, { once: true });
      this.pending.set(id, {
        ...(options.writeOperation !== undefined ? { writeOperation: options.writeOperation } : {}),
        resolve: (value) => {
          options.signal.removeEventListener('abort', onAbort);
          resolve(value);
        },
        reject: (error) => {
          options.signal.removeEventListener('abort', onAbort);
          reject(error);
        },
      });
      try {
        this.writeLine(payload, options.writeOperation);
      } catch (error) {
        this.pending.delete(id);
        options.signal.removeEventListener('abort', onAbort);
        reject(error);
      }
    });
  }

  async notify(
    method: string,
    params: Record<string, unknown> | undefined,
    signal: AbortSignal,
  ): Promise<void> {
    signal.throwIfAborted();
    const payload: JsonRpcNotification = {
      jsonrpc: '2.0',
      method,
      ...(params !== undefined ? { params } : {}),
    };
    this.writeLine(payload, false);
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.rejectAllPending();
    const child = this.child;
    if (!child) return;
    try {
      child.stdin.end();
    } catch {
      // Ignore already-closed stdin.
    }
    const exited = this.exitPromise ?? Promise.resolve();
    const wait = (ms: number) =>
      new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, ms);
        timer.unref();
      });
    await Promise.race([exited, wait(1_500)]);
    if (child.exitCode === null && child.signalCode === null) {
      try {
        child.kill('SIGTERM');
      } catch {
        // Ignore already-exited child.
      }
      await Promise.race([exited, wait(500)]);
    }
    if (child.exitCode === null && child.signalCode === null) {
      try {
        child.kill('SIGKILL');
      } catch {
        // Ignore already-exited child.
      }
      await exited;
    }
  }
}
