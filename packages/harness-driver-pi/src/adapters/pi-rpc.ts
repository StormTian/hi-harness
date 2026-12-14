import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { once } from 'node:events';
import type { AgentSessionEvent, RpcCommand, RpcResponse } from '@earendil-works/pi-coding-agent';
import type { PiOptions } from '../contract.js';

type Reply<T extends RpcCommand['type']> = Extract<RpcResponse, { command: T; success: true }>;
type Data<T extends RpcCommand['type']> = Reply<T> extends { data: infer D } ? D : undefined;
export type HostCall = (method: string, data: unknown) => Promise<unknown>;

export class PiTransportError extends Error {
  constructor(readonly reason: 'runtime_timeout' | 'runtime_connection_lost') {
    super(reason);
  }
}

const maxFrameBytes = 16 * 1024 * 1024;

export class PiRpc {
  private readonly pending = new Map<
    string,
    { command: string; resolve(value: unknown): void; reject(error: Error): void }
  >();
  onEvent?: (event: AgentSessionEvent) => void;
  onFailure?: (error: PiTransportError) => void;
  private failure?: PiTransportError;
  private closing?: Promise<void>;
  get alive() {
    return !this.failure;
  }

  private constructor(
    private child: ChildProcessWithoutNullStreams,
    private release: () => Promise<void>,
    private readonly directory: string,
    private readonly timeoutMs: number,
  ) {
    const fail = () => this.disconnect(new PiTransportError('runtime_connection_lost'));
    child.once('error', fail);
    child.once('close', fail);
    child.stdin.once('error', fail);
    child.stderr.resume();
    const parts: Buffer[] = [];
    let size = 0;
    child.stdout.on('data', (chunk: Buffer) => {
      while (chunk.length && this.alive) {
        const nl = chunk.indexOf(10);
        const part = nl < 0 ? chunk : chunk.subarray(0, nl);
        size += part.length;
        if (size > maxFrameBytes) {
          fail();
          return;
        }
        parts.push(part);
        if (nl < 0) return;
        try {
          this.receive(JSON.parse(Buffer.concat(parts, size).toString('utf8')));
        } catch {
          fail();
          return;
        }
        parts.length = 0;
        size = 0;
        chunk = chunk.subarray(nl + 1);
      }
    });
    child.stdout.once('error', fail);
    child.stdout.once('end', fail);
  }

  private receive(message: RpcResponse | AgentSessionEvent) {
    if (!message || typeof message.type !== 'string') throw new Error('Invalid Pi RPC frame');
    if (message.type !== 'response') {
      this.onEvent?.(message);
      return;
    }
    const request = message.id && this.pending.get(message.id);
    if (!request) return;
    if (message.command !== request.command || typeof message.success !== 'boolean')
      throw new Error('Invalid Pi RPC response');
    this.pending.delete(message.id!);
    if (message.success) request.resolve('data' in message ? message.data : undefined);
    else request.reject(new Error(message.error || 'Pi RPC failed'));
  }

  private disconnect(error: PiTransportError) {
    if (this.failure) return;
    this.failure = error;
    for (const request of this.pending.values()) request.reject(error);
    this.pending.clear();
    this.onFailure?.(error);
    // A timed-out command can still take effect. Quarantine the child and revoke its callbacks.
    this.closing = this.shutdown();
    void this.closing.catch(() => {});
  }

  private async shutdown() {
    const cleanup = this.release();
    try {
      if (this.child.pid && this.child.exitCode === null && this.child.signalCode === null) {
        const exit = once(this.child, 'exit').catch(() => {});
        this.child.kill();
        const timer = setTimeout(() => this.child.kill('SIGKILL'), 2000);
        try {
          await exit;
        } finally {
          clearTimeout(timer);
        }
      }
    } finally {
      try {
        await cleanup;
      } finally {
        await rm(this.directory, { recursive: true, force: true });
      }
    }
  }

  static async start(options: PiOptions, cwd: string, args: string[], host: HostCall) {
    const directory = await mkdtemp(join(tmpdir(), 'hh-pi-'));
    const bootstrapToken = randomUUID();
    let activeToken: string | undefined = bootstrapToken;
    let version: string | undefined;
    const server = createServer({ requestTimeout: 30_000 }, async (req, res) => {
      if (
        !activeToken ||
        req.method !== 'POST' ||
        req.headers.authorization !== 'Bearer ' + activeToken
      ) {
        res.writeHead(403).end();
        return;
      }
      try {
        let size = 0;
        const chunks: Buffer[] = [];
        for await (const chunk of req) {
          size += chunk.length;
          if (size > maxFrameBytes) {
            res.writeHead(413).end();
            return;
          }
          chunks.push(chunk);
        }
        const { method, data } = JSON.parse(Buffer.concat(chunks, size).toString());
        if (
          !activeToken ||
          req.headers.authorization !== 'Bearer ' + activeToken ||
          (method === 'bootstrap') !== (activeToken === bootstrapToken)
        ) {
          res.writeHead(403).end();
          return;
        }
        if (method === 'bootstrap') {
          activeToken = randomUUID();
          res.end(JSON.stringify({ token: activeToken, configuration: await host(method, data) }));
          return;
        }
        if (method === 'ready') {
          if (typeof data !== 'string' || !data.length) throw new Error('Missing Pi version');
          version = data;
        }
        const result = await host(method, data);
        res.end(JSON.stringify(result ?? null));
      } catch (error) {
        res
          .writeHead(400)
          .end(JSON.stringify(error instanceof Error ? error.message : 'Host call failed'));
      }
    });
    const release = async () => {
      activeToken = undefined;
      const closed = new Promise<void>((resolve) => server.close(() => resolve()));
      server.closeAllConnections();
      await closed;
    };
    server.maxConnections = 64;
    let rpc: PiRpc | undefined;
    try {
      // The native HTTP client has a separate retry budget from Pi's agent-turn retry.
      await writeFile(
        join(directory, 'settings.json'),
        JSON.stringify({ retry: { provider: { maxRetries: 0 } } }),
        { mode: 0o600 },
      );
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('Pi extension listener failed');
      const extension =
        typeof __dirname === 'string'
          ? join(__dirname, 'pi-extension.mjs')
          : fileURLToPath(
              new URL(
                'pi-extension.mjs',
                import.meta.resolve('@hi-harness/harness-adapter/driver'),
              ),
            );
      const child = spawn(
        options.command ?? 'pi',
        [
          ...(options.commandArgs ?? []),
          '--mode',
          'rpc',
          '--offline',
          '--no-approve',
          '--no-extensions',
          '--no-mcp',
          '--no-skills',
          '--no-context-files',
          '--no-themes',
          '--no-prompt-templates',
          '-e',
          extension,
          ...args,
        ],
        {
          cwd,
          windowsHide: true,
          stdio: 'pipe',
          env: {
            ...(options.env ?? process.env),
            PI_CODING_AGENT_DIR: directory,
            HH_PI_EXTENSION_URL: 'http://127.0.0.1:' + address.port,
            HH_PI_EXTENSION_TOKEN: bootstrapToken,
          },
        },
      );
      rpc = new PiRpc(child, release, directory, options.timeoutMs ?? 30000);
      const state = await rpc.request({ type: 'get_state' });
      if (
        !version ||
        typeof state?.sessionId !== 'string' ||
        !state.sessionId ||
        state.isStreaming !== false
      )
        throw new Error('Incompatible Pi RPC or hi harness extension');
      await rpc.request({ type: 'set_auto_retry', enabled: false });
      return { rpc, state, version };
    } catch (error) {
      if (rpc) await rpc.stop();
      else {
        try {
          await release();
        } finally {
          await rm(directory, { recursive: true, force: true });
        }
      }
      throw error;
    }
  }

  async request<T extends RpcCommand['type']>(
    command: Extract<RpcCommand, { type: T }> & { type: T },
    timeout = this.timeoutMs,
  ): Promise<Data<T>> {
    if (this.failure) throw this.failure;
    const id = randomUUID();
    return new Promise<Data<T>>((resolve, reject) => {
      const timer = setTimeout(
        () => this.disconnect(new PiTransportError('runtime_timeout')),
        timeout,
      );
      this.pending.set(id, {
        command: command.type,
        resolve: (value) => {
          clearTimeout(timer);
          resolve(value as Data<T>);
        },
        reject: (error) => {
          clearTimeout(timer);
          reject(error);
        },
      });
      this.child.stdin.write(JSON.stringify({ ...command, id }) + '\n');
    });
  }

  async stop(reason: PiTransportError['reason'] = 'runtime_connection_lost') {
    this.disconnect(new PiTransportError(reason));
    await this.closing;
  }
}
