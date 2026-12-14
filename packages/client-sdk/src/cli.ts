import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import {
  pluginInstallOptions,
  pluginUninstallCommand,
  pluginUninstallOptions,
  pluginUpdateCommand,
  pluginUpdateOptions,
  type RecallMode,
} from '@hi-harness/contracts';
import { createChatClient } from './chat.js';
import { createGatewayClient, GatewayClientError } from './client.js';
import { createMemoryClient } from './memory.js';

const usage = `Usage
  hh install <package>[@version] [--allow=permission,...]    Install and enable a trusted npm plugin
  hh update [package] [--check] [--allow=permission,...]     Grant new permissions only for a named update
  hh uninstall <package|pluginId>                            Uninstall a user-installed npm plugin
  hh memory generate --profile ID --text TEXT [--request-id ID] [--wait-seconds SECONDS]
  hh memory recall --query TEXT [--mode hybrid|keyword|vector|graph] [--top-k COUNT]
  hh chat send --text TEXT [--profile ID | --conversation ID] [--request-id ID] [--wait-seconds SECONDS]

Set HH_URL and HH_API_TOKEN to connect. Set HH_AGENT_ID to select an Agent.
Commands print JSON. Set --wait-seconds 0 to return after message acceptance.`;

function required(value: string | undefined, name: string): string {
  if (!value?.trim()) throw new Error(name + ' is required');
  return value;
}

function count(value: string, name: string, min: number, max: number): number {
  const number = Number(value);
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(number) || number < min || number > max)
    throw new Error(name + ' must be an integer between ' + min + ' and ' + max);
  return number;
}

async function poll<T>(
  deadline: number,
  check: () => Promise<T | undefined>,
): Promise<T | undefined> {
  while (Date.now() < deadline) {
    const result = await check();
    if (result !== undefined) return result;
    const remaining = deadline - Date.now();
    if (remaining > 0) await delay(Math.min(remaining, 1000));
  }
}

function clients() {
  const gateway = createGatewayClient({
    baseUrl: required(process.env.HH_URL, 'HH_URL'),
    token: required(process.env.HH_API_TOKEN, 'HH_API_TOKEN'),
    ...(process.env.HH_AGENT_ID ? { agentId: process.env.HH_AGENT_ID } : {}),
  });
  const transport = {
    request: (path: string, method: 'GET' | 'POST' = 'GET', body?: unknown) =>
      gateway.request(method, path, body),
  };
  return { chat: createChatClient(transport), memory: createMemoryClient(transport) };
}

const stringOption = { type: 'string' } as const;
const sourceOptions = {
  text: stringOption,
  'request-id': stringOption,
  'wait-seconds': stringOption,
};

async function generate(args: string[]) {
  const { values } = parseArgs({ args, options: { ...sourceOptions, profile: stringOption } });
  const profile = required(values.profile, '--profile');
  const source = required(values.text, '--text');
  const requestId = required(values['request-id'] ?? randomUUID(), '--request-id');
  const waitSeconds = count(values['wait-seconds'] ?? '1200', '--wait-seconds', 0, 3600);
  const { chat } = clients();

  const { conversationId } = await chat.createHistoryDraft(profile, requestId);
  const accepted = await chat.send(conversationId, source, requestId);
  const message = accepted.messages.find(
    (item) => item.role === 'user' && item.clientMessageId === requestId,
  );
  const receipt = { conversationId, requestId, messageId: message?.id };
  if (!waitSeconds) return { status: 'accepted', ...receipt };
  if (!message) return { status: 'source_unconfirmed', ...receipt };

  const deadline = Date.now() + waitSeconds * 1000;
  const sourceId = 'message:' + message.id;
  const entries = await poll(deadline, async () => {
    let cursor: string | undefined;
    do {
      const page = await chat.memoryEntries({ limit: 100, ...(cursor ? { cursor } : {}) });
      const matches = page.items.filter(
        (entry) =>
          entry.origin === 'memory-compress' &&
          entry.evidence?.some((evidence) => evidence.sourceId === sourceId),
      );
      if (matches.length) return matches;
      cursor = page.nextCursor;
    } while (cursor && Date.now() < deadline);
  });
  return entries
    ? { status: 'generated', ...receipt, entries }
    : { status: 'timed_out', ...receipt };
}

function recallMode(value: string): RecallMode {
  if (value === 'hybrid' || value === 'keyword' || value === 'vector' || value === 'graph')
    return value;
  throw new Error('--mode must be hybrid, keyword, vector, or graph');
}

async function recall(args: string[]) {
  const { values } = parseArgs({
    args,
    options: { query: stringOption, mode: stringOption, 'top-k': stringOption },
  });
  const query = required(values.query, '--query');
  const mode = recallMode(values.mode ?? 'hybrid');
  const topK = values['top-k'] === undefined ? undefined : count(values['top-k'], '--top-k', 1, 50);
  return clients().memory.recall({ query, mode, ...(topK === undefined ? {} : { topK }) });
}

async function send(args: string[]) {
  const { values } = parseArgs({
    args,
    options: { ...sourceOptions, profile: stringOption, conversation: stringOption },
  });
  if (values.profile !== undefined && values.conversation !== undefined)
    throw new Error('Use either --profile or --conversation');
  const text = required(values.text, '--text');
  const requestId = required(values['request-id'] ?? randomUUID(), '--request-id');
  const waitSeconds = count(values['wait-seconds'] ?? '120', '--wait-seconds', 0, 3600);
  const { chat } = clients();

  const conversationId =
    values.conversation !== undefined
      ? required(values.conversation, '--conversation')
      : values.profile === undefined
        ? (await chat.mainConversation()).conversationId
        : (await chat.main(required(values.profile, '--profile'))).conversationId;
  const update = pluginUpdateCommand(text);
  const uninstall = pluginUninstallCommand(text);
  if (update || uninstall || pluginInstallOptions(text)) {
    const result = update
      ? await chat.updatePluginsFromChat(conversationId, text, requestId)
      : uninstall
        ? await chat.uninstallPluginFromChat(conversationId, text, requestId)
        : await chat.installPluginFromChat(conversationId, text, requestId);
    const message = result.messages.find((item) => item.clientMessageId === requestId);
    return { status: 'accepted', conversationId, requestId, messageId: message?.id };
  }
  const accepted = await chat.send(conversationId, text, requestId);
  const message = accepted.messages.find(
    (item) => item.role === 'user' && item.clientMessageId === requestId,
  );
  const receipt = { conversationId, requestId, messageId: message?.id };
  if (!waitSeconds) return { status: 'accepted', ...receipt };
  if (!message) return { status: 'source_unconfirmed', ...receipt };

  const deadline = Date.now() + waitSeconds * 1000;
  let snapshot = accepted;
  const run = await poll(deadline, async () => {
    const active = snapshot.runs
      ?.filter(({ trigger }) => trigger.kind === 'human' && trigger.messageId === message.id)
      .at(-1);
    if (active && active.status !== 'starting' && active.status !== 'running') return active;
    if (active && snapshot.userInputRequests?.some(({ runId }) => runId === active.runId))
      return { ...active, status: 'awaiting_input' as const };
    snapshot = await chat.get(conversationId);
  });
  if (!run) return { status: 'timed_out', ...receipt };
  const runReceipt = { ...receipt, runId: run.runId };
  if (run.status === 'awaiting_input') return { status: run.status, ...runReceipt };

  const detail = await chat.run(conversationId, run.runId);
  const reply =
    snapshot.messages
      .filter(
        (item) =>
          item.role === 'assistant' &&
          !item.userInputRequest &&
          (item.runId === run.runId ||
            (item.source?.kind === 'speak' && item.source.runId === run.runId)),
      )
      .map((item) => item.text)
      .filter(Boolean)
      .join('\n') ||
    detail.messages
      .filter((item) => item.role === 'assistant' && item.phase !== 'commentary')
      .flatMap(({ content }) =>
        content.flatMap((part) => (part.type === 'text' ? [part.text] : [])),
      )
      .join('\n');
  return {
    status: detail.status,
    ...runReceipt,
    ...(detail.failureReason ? { failureReason: detail.failureReason } : {}),
    reply,
  };
}

async function main([group, command, ...args]: string[]) {
  if (group === undefined || [group, command, ...args].includes('--help')) {
    console.log(usage);
    return;
  }
  if (group === 'update') {
    const options = pluginUpdateOptions(command === undefined ? [] : [command, ...args]);
    if (!options) throw new Error('Usage: hh update [package] [--check] [--allow=permission,...]');
    const results = await clients().chat.updatePlugins(options);
    console.log(JSON.stringify(results));
    if (results.some((item) => item.status === 'failed')) process.exitCode = 1;
    return;
  }
  if (group === 'uninstall') {
    const input = command && args.length === 0 ? pluginUninstallOptions([command]) : undefined;
    if (!input) throw new Error('Usage: hh uninstall <package|pluginId>');
    console.log(JSON.stringify(await clients().chat.uninstallPlugin(input.target)));
    return;
  }
  if (group === 'install') {
    const input =
      command &&
      !/\s/.test(command) &&
      args.length <= 1 &&
      args.every((a) => a.startsWith('--allow=') && !/\s/.test(a))
        ? pluginInstallOptions(['hh', 'install', command, ...args].join(' '))
        : undefined;
    if (!input) throw new Error('Usage: hh install <package>[@version] [--allow=permission,...]');
    console.log(JSON.stringify(await clients().chat.installPlugin(input.spec, input.allow)));
    return;
  }
  if (group === 'memory' && command === 'recall') {
    console.log(JSON.stringify(await recall(args)));
    return;
  }
  let result;
  if (group === 'memory' && command === 'generate') result = await generate(args);
  else if (group === 'chat' && command === 'send') result = await send(args);
  else throw new Error('Unknown command. Run hh --help for usage.');

  console.log(JSON.stringify(result));
  if (!['accepted', 'generated', 'succeeded'].includes(result.status)) process.exitCode = 1;
}

void main(process.argv.slice(2)).catch((error: unknown) => {
  const message =
    error instanceof GatewayClientError
      ? `${['install', 'update', 'uninstall'].includes(process.argv[2] ?? '') ? error.message + ' ' : ''}Gateway request failed (${error.status} ${error.code})${error.requestId ? ' request ' + error.requestId : ''}`
      : error instanceof Error
        ? error.message
        : 'Command failed';
  console.error(message);
  process.exitCode = 1;
});
