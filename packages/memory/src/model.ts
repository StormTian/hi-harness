import { captureTokenUsage, parseModelUsage } from '@hi-harness/model-usage';
import { operationContext } from './generation-operations.js';
import { spawn } from 'node:child_process';
import { homedir } from 'node:os';
import path from 'node:path';
import { withPrivateTempDirectory, writePrivateTextFile, readTextFile } from '@hi-harness/fs';
import { createLogger } from '@hi-harness/observability';
import type { MemoryModel, MemoryRequest } from './generation-api.js';
import {
  estimateMemoryInputTokens,
  maxInputTokens,
  memoryInputBudget,
} from './generation-request.js';

async function createIsolatedCodexHome(directory: string) {
  const source = process.env.HH_LIVE_CODEX_HOME ?? path.join(homedir(), '.codex');
  try {
    const auth = JSON.parse(await readTextFile(path.join(source, 'auth.json'))) as {
      auth_mode?: string;
      tokens?: { access_token?: unknown; account_id?: unknown; refresh_token?: unknown };
    };
    if (
      auth.auth_mode !== 'chatgpt' ||
      typeof auth.tokens?.access_token !== 'string' ||
      typeof auth.tokens.account_id !== 'string'
    )
      return undefined;
    const home = path.join(directory, 'codex-home');
    await writePrivateTextFile(
      path.join(home, 'auth.json'),
      JSON.stringify({
        ...auth,
        tokens: { ...auth.tokens, refresh_token: '' },
      }),
    );
    return home;
  } catch {
    return undefined;
  }
}

/** Separate CLI process, fixed instructions file, stdin data and schema-constrained final output. */
export function createCodexMemoryModel(
  options: {
    command?: string;
    model?: string;
    contextWindow?: number;
    timeoutMs?: number;
  } = {},
): MemoryModel {
  const log = createLogger('memory-model');
  const contextWindow = options.contextWindow ?? 128_000;
  const inputTokenReserve = 16_000;
  return {
    model: options.model ?? 'codex-default',
    contextWindow,
    inputTokenReserve,
    async generate(_context: unknown, request: MemoryRequest, { signal } = {}) {
      signal?.throwIfAborted();
      const requestBytes = Buffer.byteLength(JSON.stringify(request), 'utf8');
      const sourceIds = [
        ...request.events.map((event) => event.sourceId),
        ...request.sessions.map((session) => session.sourceId),
      ];
      log.info('memory_model.started', {
        model: options.model ?? 'codex-default',
        requestBytes,
        eventCount: request.events.length,
        sessionSourceCount: request.sessions.length,
        sourceIds,
        conversationIds: [
          ...new Set(
            request.sessions
              .map((source) => source.conversationId)
              .filter((id): id is string => Boolean(id)),
          ),
        ],
      });
      if (estimateMemoryInputTokens(request) + inputTokenReserve > memoryInputBudget(contextWindow))
        throw new Error('memory_input_exceeds_budget');
      return withPrivateTempDirectory(async (directory) => {
        const instructions = path.join(directory, 'instructions.md');
        const schema = path.join(directory, 'schema.json');
        const output = path.join(directory, 'result.json');
        await writePrivateTextFile(instructions, request.systemPrompt);
        const operations = request.outputSchema.type === 'array';
        // Codex structured outputs require an object at the root and all keys required.
        const wireSchema = operations
          ? {
              type: 'object',
              additionalProperties: false,
              required: ['operations'],
              properties: { operations: request.outputSchema },
            }
          : request.outputSchema;
        await writePrivateTextFile(schema, JSON.stringify(wireSchema));
        const args = [
          'exec',
          '--ignore-user-config',
          '--skip-git-repo-check',
          '--sandbox',
          'read-only',
          '--json',
          '--color',
          'never',
          '--cd',
          directory,
          '--output-schema',
          schema,
          '--output-last-message',
          output,
          '-c',
          `model_instructions_file=${JSON.stringify(instructions)}`,
          '-c',
          'developer_instructions=""',
          '-c',
          'project_doc_max_bytes=0',
          '-c',
          'suppress_unstable_features_warning=true',
          '-c',
          'approval_policy="never"',
          '-c',
          'web_search="disabled"',
          '--enable',
          'skip_host_skill_discovery',
          ...[
            'apps',
            'memories',
            'multi_agent',
            'shell_tool',
            'unified_exec',
            'hooks',
            'computer_use',
            'browser_use',
            'view_image',
          ].flatMap((name) => ['--disable', name]),
          ...(options.model ? ['--model', options.model] : []),
          '-',
        ];
        // Do not inherit desktop tool sockets, outer chat identity or injected task context.
        const env = Object.fromEntries(
          Object.entries(process.env).filter(
            ([key]) => !key.startsWith('CODEX_') || key === 'CODEX_HOME',
          ),
        );
        const isolatedHome = await createIsolatedCodexHome(directory);
        if (isolatedHome) env.CODEX_HOME = isolatedHome;
        else delete env.CODEX_HOME;
        signal?.throwIfAborted();
        const events = await new Promise<string>((resolve, reject) => {
          const child = spawn(options.command ?? 'codex', args, {
            cwd: directory,
            env,
            stdio: ['pipe', 'pipe', 'pipe'],
            ...(signal ? { signal, killSignal: 'SIGKILL' } : {}),
          });
          let stdout = '';
          let failure: Error | undefined;
          const stop = (reason: string) => {
            failure = new Error(reason);
            child.kill('SIGKILL');
          };
          const timer = setTimeout(
            () => stop('memory_codex_timeout'),
            options.timeoutMs ?? 180_000,
          );
          child.stdout.setEncoding('utf8');
          child.stdout.on('data', (chunk: string) => {
            stdout += chunk;
            if (Buffer.byteLength(stdout) > 2 * 1024 * 1024) stop('memory_codex_output_too_large');
          });
          // CLI stderr may include source content or credentials; do not persist or expose it.
          child.stderr.resume();
          child.stdin.on('error', (error: NodeJS.ErrnoException) => {
            if (error.code !== 'EPIPE') {
              failure = error;
              child.kill('SIGKILL');
            }
          });
          child.on('error', (error) => {
            clearTimeout(timer);
            reject(error);
          });
          child.on('close', (code) => {
            clearTimeout(timer);
            if (failure) reject(failure);
            else if (code !== 0) reject(new Error(`memory_codex_exit_${code}`));
            else resolve(stdout);
          });
          child.stdin.end(
            JSON.stringify({
              environment: request.environment,
              ...(operations
                ? { existing_memories: operationContext(request) }
                : { existingContext: request.existingContext }),
              ...(request.globalMemories ? { global_memories: request.globalMemories } : {}),
              events: request.events,
              sessions: request.sessions,
              ...(request.adjudication ? { adjudication: request.adjudication } : {}),
            }),
          );
        });
        let inputTokens: number | undefined;
        let outputTokens: number | undefined;
        let cachedInputTokens: number | undefined;
        let threadId: string | undefined;
        for (const line of events.split('\n').filter(Boolean)) {
          const event = JSON.parse(line) as {
            type: string;
            thread_id?: string;
            usage?: { input_tokens?: number; output_tokens?: number; cached_input_tokens?: number };
            item?: { type?: string };
          };
          if (event.type === 'turn.failed' || event.type === 'error')
            throw new Error('memory_codex_failed');
          if (event.item && event.item.type !== 'agent_message' && event.item.type !== 'reasoning')
            throw new Error(`memory_codex_unexpected_item_${event.item.type}`);
          if (event.type === 'thread.started') threadId = event.thread_id;
          if (event.type === 'turn.completed') {
            inputTokens = event.usage?.input_tokens;
            outputTokens = event.usage?.output_tokens;
            cachedInputTokens = event.usage?.cached_input_tokens;
            const usage = parseModelUsage('responses', {
              usage: {
                ...event.usage,
                input_tokens_details: { cached_tokens: event.usage?.cached_input_tokens },
              },
            });
            if (usage) captureTokenUsage(usage, options.model);
          }
        }
        if (!Number.isInteger(inputTokens) || inputTokens! < 0)
          throw new Error('memory_codex_missing_usage');
        if (inputTokens! > maxInputTokens) throw new Error('memory_codex_input_limit_violated');
        if (!threadId) throw new Error('memory_codex_missing_thread');
        log.info('memory_model.finished', {
          model: options.model ?? 'codex-default',
          threadId,
          inputTokens,
          requestBytes,
          sourceIds,
        });
        return {
          output: JSON.parse(await readTextFile(output)),
          inputTokens: inputTokens!,
          ...(outputTokens === undefined ? {} : { outputTokens }),
          ...(cachedInputTokens === undefined ? {} : { cachedInputTokens }),
          threadId,
        };
      });
    },
  };
}
