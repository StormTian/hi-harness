// Loaded inside the selected Pi CLI. Pi supplies these imports, including in its standalone binary.
import {
  VERSION,
  SessionManager,
  createBashToolDefinition,
  type ExtensionAPI,
  type ToolDefinition,
} from '@earendil-works/pi-coding-agent';
import { realpath, stat } from 'node:fs/promises';
import type { CustomModel, Snapshot } from '@hi-harness/harness-adapter/driver';
import { PiToolOutput } from './adapters/pi-tool-output.js';

import { transcript } from './pi-history.js';
export interface Bootstrap {
  models: CustomModel[];
  tools: Snapshot['tools'];
  shell: boolean;
  history?: {
    cwd: string;
    directory: string;
    id?: string;
    read?: boolean;
    forkCwd?: string;
  };
}

// One snapshot per external reader. Recheck the file on every request, including a retry of the
// same page. A changed or removed file invalidates both the session identity and branch cursors.
export function nativeHistoryPages(cwd: string, canonical: string, directory: string) {
  let previous:
    | { id: string; file: string; version: string; read: ReturnType<typeof transcript> }
    | undefined;
  async function version(file: string) {
    const s = await stat(file, { bigint: true });
    return [s.dev, s.ino, s.size, s.mtimeNs, s.ctimeNs].join(':');
  }
  return async (id: string, cursor?: string, limit?: number) => {
    if (previous?.id === id) {
      try {
        if ((await version(previous.file)) === previous.version)
          return previous.read(cursor, limit);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
    }
    previous = undefined;
    const file =
      SessionManager.findById(cwd, id, directory) ??
      (canonical !== cwd ? SessionManager.findById(canonical, id, directory) : undefined);
    if (!file) throw new Error('Pi native session was not found');
    const stamp = await version(file);
    const manager = SessionManager.open(file, directory);
    if (manager.getSessionId() !== id) throw new Error('Pi native session identity changed');
    // The history header must agree with the directory configured by the host.
    const recorded = manager.getHeader()?.cwd;
    const root = recorded === cwd || recorded === canonical ? recorded : undefined;
    previous = { id, file, version: stamp, read: transcript(manager, id, root) };
    return previous.read(cursor, limit);
  };
}

export default async function extension(pi: ExtensionAPI) {
  const url = process.env.HH_PI_EXTENSION_URL;
  let token = process.env.HH_PI_EXTENSION_TOKEN;
  delete process.env.HH_PI_EXTENSION_URL;
  delete process.env.HH_PI_EXTENSION_TOKEN;
  if (!url || !token) throw new Error('Missing Pi driver connection');
  async function call<T>(method: string, data?: unknown): Promise<T> {
    const response = await fetch(url!, {
      method: 'POST',
      redirect: 'error',
      headers: { authorization: 'Bearer ' + token },
      body: JSON.stringify({ method, data }),
    });
    if (!response.ok) throw new Error(String(await response.json()));
    return (await response.json()) as T;
  }
  const initialized = await call<{ token: string; configuration: Bootstrap }>('bootstrap', {
    sessionFork: typeof SessionManager.prototype.createBranchedSession === 'function',
  });
  token = initialized.token;
  const boot = initialized.configuration;
  if (boot.history) {
    const { cwd, directory, id } = boot.history;
    const canonical = await realpath(cwd);
    if (boot.history.read) {
      const read = nativeHistoryPages(cwd, canonical, directory);
      pi.registerCommand('hh-history-page', {
        description: 'Read native session history for the local driver.',
        async handler(args) {
          try {
            const { id, cursor, limit } = JSON.parse(args);
            const page = await read(id, cursor, limit);
            for (let i = 0; i < page.messages.length; i += 32) {
              await call('messages', page.messages.slice(i, i + 32));
            }
            const { messages: _, ...metadata } = page;
            await call('history', metadata);
          } catch (error) {
            await call(
              'historyError',
              error instanceof Error ? error.message : 'Pi history unavailable',
            );
          }
        },
      });
      // This private no-session process has no model work. Abort any unrecognized prompt.
      pi.on('input', async () => ({ action: 'handled' }));
      await call('ready', VERSION);
      return;
    }
    if (id === undefined) {
      const items = await SessionManager.list(cwd, directory);
      if (canonical !== cwd)
        items.push(
          ...(await SessionManager.list(canonical, directory)).filter(
            (item) => !items.some((row) => row.id === item.id),
          ),
        );
      items.sort((a, b) => b.modified.getTime() - a.modified.getTime());
      await call(
        'history',
        items.map((item) => ({
          nativeSessionId: item.id,
          nativeSessionVersion: item.id,
          title: item.name ?? item.firstMessage,
          updatedAt: item.modified.getTime(),
        })),
      );
    } else {
      const file =
        SessionManager.findById(cwd, id, directory) ??
        SessionManager.findById(canonical, id, directory);
      if (!file) {
        await call('history', null);
        await call('ready', VERSION);
        return;
      }
      const manager = SessionManager.open(file, directory);
      if (manager.getSessionId() !== id) throw new Error('Pi native session identity changed');
      const { forkCwd } = boot.history;
      if (forkCwd !== undefined) {
        // Pi's clone operation uses a separate SessionManager at the active leaf.
        // Never switch the session owned by the source writer.
        try {
          if ((await realpath(manager.getCwd())) !== (await realpath(forkCwd)))
            throw new Error('Pi session working directory changed');
          const leaf = manager.getLeafId();
          if (!leaf) throw new Error('Cannot fork an empty Pi session');
          const branch = manager.createBranchedSession(leaf);
          if (!branch || branch === file || manager.getSessionId() === id)
            throw new Error('Pi did not create an independent session');
          await stat(branch);
          await call('history', {
            file: branch,
            cwd: manager.getCwd(),
            id: manager.getSessionId(),
          });
        } catch (error) {
          await call('historyError', error instanceof Error ? error.message : 'Pi fork failed');
        }
      } else await call('history', { file, cwd: manager.getCwd(), id });
    }
  }
  for (const model of boot.models) {
    const key = model.apiKey ?? 'no-key-required';
    // Pi uses $$ for a literal dollar and $! for a leading literal exclamation.
    const compat = {
      ...(model.protocol === 'responses' &&
      new URL(model.baseUrl).origin === 'https://api.openai.com'
        ? { supportsStrictMode: true }
        : {}),
      ...(model.compat ?? {}),
    };
    pi.registerProvider(model.provider, {
      baseUrl: model.baseUrl,
      api: model.protocol === 'responses' ? 'openai-responses' : 'openai-completions',
      apiKey: key.replaceAll('$', () => '$$').replace(/^!/, () => '$!'),
      models: [
        {
          id: model.id,
          name: model.name ?? model.id,
          reasoning: model.reasoning ?? false,
          input: ['text', 'image'],
          ...(Object.keys(compat).length > 0 ? { compat } : {}),
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          contextWindow: model.contextWindow ?? 131072,
          maxTokens: model.maxOutputTokens ?? 8192,
        },
      ],
    });
  }
  let runId: string | undefined;
  let output: PiToolOutput | undefined;
  pi.on('before_agent_start', async (_event, context) => {
    const turn = await call<{ systemPrompt: string; id: string; cancelled: boolean }>('turn').catch(
      () => undefined,
    );
    // Pi logs exceptions from hooks and continues. End this isolated child if trusted context is lost.
    if (!turn) process.exit(1);
    const { systemPrompt, id } = turn;
    runId = id;
    if (turn.cancelled) context.abort();
    pi.appendEntry('harness-run', id);
    return { systemPrompt };
  });
  pi.on('tool_call', async (event) => {
    if (!['bash', 'edit', 'write'].includes(event.toolName)) return;
    const allowed = await call<boolean>('approve', {
      runId,
      name: event.toolName,
      id: event.toolCallId,
      input: event.input,
    }).catch(() => false);
    if (!allowed) return { block: true, reason: 'The user did not approve this action.' };
  });
  for (const tool of boot.tools) {
    pi.registerTool({
      name: tool.name,
      label: tool.name,
      description: tool.description,
      parameters: tool.inputSchema as ToolDefinition['parameters'],
      async execute(id, input) {
        const result = await call('tool', { runId, id, name: tool.name, input });
        return { content: [{ type: 'text', text: JSON.stringify(result) }], details: result };
      },
    });
  }
  pi.on('tool_result', async (event, ctx) => {
    const block = event.content[0];
    if (block?.type !== 'text' || !boot.tools.some((tool) => tool.name === event.toolName)) return;
    output ??= new PiToolOutput(ctx.sessionManager.getSessionFile());
    return output.truncate(event.toolName, block.text, event.isError);
  });
  pi.on('session_shutdown', async () => {
    await output?.close();
  });
  if (boot.shell) {
    pi.registerTool({
      ...createBashToolDefinition(process.cwd()),
      async execute(id, input, signal, onUpdate, ctx) {
        const env = await call<Record<string, string>>('environment', { runId });
        signal?.throwIfAborted();
        return createBashToolDefinition(ctx.cwd, {
          spawnHook: (spawn) => ({ ...spawn, env: { ...spawn.env, ...env } }),
        }).execute(id, input, signal, onUpdate, ctx);
      },
    });
  }
  await call('ready', VERSION);
}
