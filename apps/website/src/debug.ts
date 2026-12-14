import {
  createGatewayClient,
  GatewayClientError,
  type GatewayClient,
  type SyncConnection,
} from '@hi-harness/client-sdk';
import type {
  ConversationSnapshot,
  MessageView,
  SyncServerMessage,
  TurnView,
  PluginView,
} from '@hi-harness/contracts';

const el = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const input = (id: string) => el<HTMLInputElement>(id);
let client: GatewayClient | undefined;
let connection: SyncConnection | undefined;
let localAccounts: { accountId: string; token: string }[] = [];
let generation = 0;
let wsGeneration = 0;
let snapshot: ConversationSnapshot = { cursor: '', conversations: [], messages: [], turns: [] };
let selected = '';
let plugins: PluginView[] = [];
let lastSend: { conversationId: string; text: string; clientMessageId: string } | undefined;
input('message-key').value = crypto.randomUUID();

function error(error: unknown) {
  el('error').hidden = false;
  el('error').textContent = error instanceof Error ? error.message : String(error);
}
async function action(operation: () => Promise<unknown>) {
  const started = generation;
  el('error').hidden = true;
  try {
    await operation();
  } catch (cause) {
    if (started === generation) error(cause);
  }
}
function requireClient() {
  if (!client) throw new Error('请先连接服务');
  return client;
}
function requireConversation() {
  if (!selected) throw new Error('请先打开当前 Agent 的主聊');
  return selected;
}
function log(event: SyncServerMessage) {
  const list = el('events');
  if (list.querySelector('p')) list.replaceChildren();
  const details = document.createElement('details');
  const summary = document.createElement('summary');
  const time = document.createElement('time');
  time.textContent = new Date().toLocaleTimeString('zh-CN', { hour12: false });
  const label = document.createElement('span');
  label.textContent = event.type === 'change' ? event.change.type : event.type;
  summary.append(time, label);
  const pre = document.createElement('pre');
  pre.textContent = JSON.stringify(event, null, 2);
  details.append(summary, pre);
  list.prepend(details);
  while (list.children.length > 150) list.lastElementChild?.remove();
}
function upsert<T>(items: T[], item: T, id: (value: T) => string) {
  const index = items.findIndex((value) => id(value) === id(item));
  if (index < 0) items.push(item);
  else items[index] = item;
}
function render() {
  const select = el<HTMLSelectElement>('conversations');
  select.replaceChildren();
  for (const conversation of snapshot.conversations) {
    const option = document.createElement('option');
    option.value = conversation.conversationId;
    option.textContent = conversation.title;
    select.append(option);
  }
  if (!snapshot.conversations.some((item) => item.conversationId === selected))
    selected = snapshot.conversations[0]?.conversationId ?? '';
  select.value = selected;
  el('conversation-id').textContent = 'conversationId ' + (selected || '—');
  el('cursor').textContent = snapshot.cursor || '—';
  const messages = el('messages');
  const rows = snapshot.messages
    .filter((message) => message.conversationId === selected)
    .sort((a, b) => a.seq - b.seq);
  messages.replaceChildren();
  if (!rows.length) {
    const empty = document.createElement('div');
    empty.className = 'empty';
    empty.textContent = selected
      ? '会话已就绪。发送消息开始调试。'
      : '连接后打开当前 Agent 的主聊。';
    messages.append(empty);
  }
  for (const message of rows) {
    const article = document.createElement('article');
    article.className = 'message ' + message.role;
    const meta = document.createElement('div');
    meta.className = 'message-meta';
    const role = document.createElement('span');
    role.textContent = message.role.toUpperCase() + ' / #' + message.seq;
    const id = document.createElement('span');
    id.textContent = message.messageId.slice(0, 8);
    id.title = message.messageId;
    const text = document.createElement('div');
    text.className = 'message-text';
    text.textContent = message.text;
    meta.append(role, id);
    article.append(meta, text);
    messages.append(article);
  }
  messages.scrollTop = messages.scrollHeight;
  const turns = el('turns');
  turns.replaceChildren();
  for (const turn of snapshot.turns
    .filter((item) => item.conversationId === selected)
    .slice(-5)
    .reverse()) {
    const row = document.createElement('div');
    row.className = 'turn';
    const state = document.createElement('span');
    state.className = 'badge ' + (turn.state === 'succeeded' ? '' : 'neutral');
    state.textContent = turn.state;
    const detail = document.createElement('div');
    detail.className = 'turn-detail';
    detail.textContent =
      'turn ' + turn.turnId.slice(0, 8) + ' · run ' + (turn.runId?.slice(0, 8) ?? 'pending');
    if (turn.reason) {
      const reason = document.createElement('div');
      reason.className = 'turn-reason';
      reason.textContent = turn.reason;
      detail.append(reason);
    }
    row.append(state, detail);
    if (!['succeeded', 'failed', 'cancelled', 'unknown_outcome'].includes(turn.state)) {
      const stop = document.createElement('button');
      stop.textContent = '停止';
      stop.onclick = () =>
        void action(async () => {
          const current = requireClient();
          const updated = await current.cancel(turn.conversationId, turn.turnId);
          if (current === client) updateTurn(updated);
        });
      row.append(stop);
    }
    turns.append(row);
  }
}
function updateTurn(turn: TurnView) {
  upsert(snapshot.turns, turn, (item) => item.turnId);
  render();
}
function sync(event: SyncServerMessage) {
  log(event);
  if (event.type === 'snapshot') snapshot = event.snapshot;
  if (event.type === 'change') {
    const change = event.change;
    if (change.type === 'conversation.created')
      upsert(snapshot.conversations, change.conversation, (item) => item.conversationId);
    if (change.type === 'message.created')
      upsert(snapshot.messages, change.message, (item) => item.messageId);
    if (change.type === 'turn.updated') upsert(snapshot.turns, change.turn, (item) => item.turnId);
    snapshot.cursor = change.cursor;
  }
  if (event.type === 'caught_up') snapshot.cursor = event.cursor;
  if (['snapshot', 'change', 'caught_up'].includes(event.type)) render();
}
function connectWs(reset = false) {
  const current = requireClient();
  const revision = ++wsGeneration;
  connection?.close();
  connection = current.connect({
    ...(!reset && snapshot.cursor ? { cursor: snapshot.cursor } : {}),
    reconnect: input('auto-reconnect').checked,
    onEvent: (event) => {
      if (current === client && revision === wsGeneration) sync(event);
    },
    onState(state) {
      if (current !== client || revision !== wsGeneration) return;
      el('connection').textContent = 'WS ' + state;
      el('connection').className = 'badge ' + (state === 'connected' ? '' : 'neutral');
    },
    onError: (cause) => {
      if (current === client && revision === wsGeneration) error(cause);
    },
  });
}
function clearScope() {
  generation++;
  wsGeneration++;
  client = undefined;
  connection?.close();
  connection = undefined;
  snapshot = { cursor: '', conversations: [], messages: [], turns: [] };
  selected = '';
  lastSend = undefined;
  plugins = [];
  el('events').replaceChildren();
  el('plugins').replaceChildren();
  el('identity').textContent = '尚未认证';
  el('mode').textContent = '尚未连接';
  el('connection').textContent = 'WS disconnected';
  el('connection').className = 'badge neutral';
  el('response').textContent = '响应将在这里显示。';
  el('http-status').textContent = 'READY';
  el('plugin-result').textContent = '插件调用结果将在这里显示。';
  el('receipt').textContent = 'HTTP 接收成功表示已持久排队，执行状态另行同步。';
  el<HTMLTextAreaElement>('message').value = '';
  input('message-key').value = crypto.randomUUID();
  el('error').hidden = true;
  render();
  renderPlugin();
  preset();
}
async function connect() {
  const agentId = el<HTMLSelectElement>('agents').value || 'default';
  const account = localAccounts.find(
    (item) => item.accountId === el<HTMLSelectElement>('accounts').value,
  );
  clearScope();
  const started = generation;
  try {
    const current = createGatewayClient({
      baseUrl: input('base-url').value,
      token: input('token').value || account?.token || '',
      agentId,
    });
    client = current;
    const status = await current.status();
    if (current !== client) return;
    el('mode').textContent =
      status.execution === 'debug_echo'
        ? 'DEBUG ECHO · 模拟执行'
        : status.execution === 'unconfigured'
          ? '执行器未配置'
          : 'EXTERNAL RUNTIME';
    el('mode').className = 'badge ' + (status.execution === 'external' ? '' : 'warning');
    el('identity').textContent =
      'account ' + status.scope?.accountId + ' / agent ' + status.scope?.agentId;
    // Management must remain usable even if a restored storage hook blocks main/snapshot.
    await refreshPlugins().catch((cause) => {
      if (current === client) error(cause);
    });
    if (current !== client) return;
    const [directory] = await Promise.all([current.agents(), current.main()]);
    if (current !== client) return;
    const select = el<HTMLSelectElement>('agents');
    select.replaceChildren();
    for (const agent of directory.items) {
      const option = document.createElement('option');
      option.value = agent.agentId;
      option.textContent = agent.name;
      select.append(option);
    }
    select.value = agentId;
    const nextSnapshot = await current.snapshot();
    if (current !== client) return;
    snapshot = nextSnapshot;
    render();
    preset();
    connectWs();
  } catch (cause) {
    if (started === generation) error(cause);
  }
}
async function send(repeat: boolean) {
  const current = requireClient();
  const message = repeat
    ? lastSend
    : {
        conversationId: requireConversation(),
        text: el<HTMLTextAreaElement>('message').value,
        clientMessageId: input('message-key').value,
      };
  if (!message) throw new Error('尚无可重发的请求');
  const receipt = await current.send(message.conversationId, message.text, message.clientMessageId);
  if (current !== client) return;
  lastSend = message;
  upsert(snapshot.messages, receipt.message, (item) => item.messageId);
  upsert(snapshot.turns, receipt.turn, (item) => item.turnId);
  el('receipt').textContent =
    (receipt.duplicate ? '重复请求 · 返回原消息' : '已持久接收') +
    ' / message ' +
    receipt.message.messageId.slice(0, 8) +
    ' / turn ' +
    receipt.turn.turnId.slice(0, 8);
  if (!repeat) {
    el<HTMLTextAreaElement>('message').value = '';
    input('message-key').value = crypto.randomUUID();
  }
  render();
}
el('connect').onclick = () => void action(connect);
function resetAgents() {
  const option = document.createElement('option');
  option.value = 'default';
  option.textContent = '默认 Agent';
  el('agents').replaceChildren(option);
}
el('accounts').onchange = () => {
  input('token').value = '';
  resetAgents();
  clearScope();
  if (el<HTMLSelectElement>('accounts').value) void action(connect);
};
for (const id of ['token', 'base-url'])
  input(id).oninput = () => {
    resetAgents();
    clearScope();
  };
el('agents').onchange = () => void action(connect);
el('create-agent').onclick = () =>
  void action(async () => {
    const current = requireClient();
    const agent = await current.createAgent(input('agent-name').value);
    if (current !== client) return;
    const option = document.createElement('option');
    option.value = agent.agentId;
    option.textContent = agent.name;
    el('agents').append(option);
    el<HTMLSelectElement>('agents').value = agent.agentId;
    input('agent-name').value = '';
    await connect();
  });
el('disconnect').onclick = () => connection?.close();
el('reconnect').onclick = () => void action(async () => connectWs());
el('reset-cursor').onclick = () => void action(async () => connectWs(true));
el('ping').onclick = () => connection?.ping();
el('clear-events').onclick = () => el('events').replaceChildren();
el('new-conversation').onclick = () =>
  void action(async () => {
    const current = requireClient();
    const conversation = await current.main();
    if (current !== client) return;
    upsert(snapshot.conversations, conversation, (item) => item.conversationId);
    selected = conversation.conversationId;
    render();
  });
el('conversations').onchange = () => {
  selected = el<HTMLSelectElement>('conversations').value;
  render();
  preset();
};
el('refresh').onclick = () =>
  void action(async () => {
    const current = requireClient();
    const id = requireConversation();
    const messages: MessageView[] = [];
    let after = 0;
    while (true) {
      const page = await current.history(id, after);
      if (current !== client) return;
      messages.push(...page.items);
      if (!page.nextCursor) break;
      after = Number(page.nextCursor);
    }
    for (const message of messages) upsert(snapshot.messages, message, (item) => item.messageId);
    render();
  });
el('composer').onsubmit = (event) => {
  event.preventDefault();
  void action(() => send(false));
};
el('duplicate').onclick = () => void action(() => send(true));
function preset() {
  const value = el<HTMLSelectElement>('preset').value;
  el<HTMLSelectElement>('method').value = value === 'external' ? 'POST' : 'GET';
  if (value !== 'custom')
    input('path').value =
      value === 'history'
        ? '/v1/conversations/' + selected + '/messages'
        : value === 'snapshot'
          ? '/v1/sync/snapshot'
          : value === 'external'
            ? '/v1/debug/external-message'
            : '/v1/status';
  el<HTMLTextAreaElement>('request-body').value =
    value === 'external'
      ? JSON.stringify(
          {
            conversationId: selected,
            messageKey: crypto.randomUUID(),
            text: '开发调试：一条外部业务通知。',
          },
          null,
          2,
        )
      : '';
}
el('preset').onchange = preset;
el('request').onclick = () =>
  void action(async () => {
    const current = requireClient();
    const method = el<HTMLSelectElement>('method').value as 'GET' | 'POST';
    const text = el<HTMLTextAreaElement>('request-body').value;
    const started = performance.now();
    try {
      const response = await current.request(
        method,
        input('path').value,
        method === 'POST' && text ? JSON.parse(text) : undefined,
      );
      if (current !== client) return;
      el('http-status').textContent = 'OK · ' + Math.round(performance.now() - started) + ' ms';
      el('response').textContent = JSON.stringify(response, null, 2);
    } catch (cause) {
      if (current !== client) return;
      el('http-status').textContent =
        cause instanceof GatewayClientError ? String(cause.status) : 'ERROR';
      el('response').textContent =
        cause instanceof GatewayClientError
          ? JSON.stringify(
              { code: cause.code, message: cause.message, requestId: cause.requestId },
              null,
              2,
            )
          : String(cause);
      throw cause;
    }
  });

function selectedPlugin() {
  const id = el<HTMLSelectElement>('plugins').value;
  const plugin = plugins.find((plugin) => plugin.manifest.id === id);
  if (!plugin) throw new Error('请先选择已注册插件');
  return plugin;
}
function renderPlugin() {
  const plugin = plugins.find(
    (item) => item.manifest.id === el<HTMLSelectElement>('plugins').value,
  );
  el('plugin-state').textContent = plugin
    ? plugin.manifest.id +
      ' @ ' +
      plugin.manifest.version +
      ' · ' +
      plugin.state +
      (plugin.configurationSource === 'file' ? ' · hh.json 管理（修改后重启）' : '') +
      (plugin.error ? ' · ' + plugin.error : '')
    : '当前未注册插件；开发模式包含 debug-tools 示例';
  el('plugin-capabilities').textContent = plugin ? '权限：' + plugin.grants.join(' · ') : '';
  el<HTMLTextAreaElement>('plugin-config').value = JSON.stringify(plugin?.config ?? {}, null, 2);
  const fileManaged = plugin?.configurationSource === 'file';
  el<HTMLTextAreaElement>('plugin-config').disabled = fileManaged;
  el<HTMLTextAreaElement>('plugin-config').placeholder = fileManaged
    ? '静态参数仅供宿主读取，不返回浏览器'
    : '{}';
  if (fileManaged) el<HTMLTextAreaElement>('plugin-config').value = '';
  el<HTMLButtonElement>('save-plugin').disabled = !plugin || plugin.desiredEnabled || fileManaged;
  el<HTMLButtonElement>('enable-plugin').disabled =
    !plugin || plugin.state === 'enabled' || fileManaged;
  el<HTMLButtonElement>('disable-plugin').disabled = !plugin || fileManaged;
  for (const id of ['plugin-status', 'plugin-push', 'plugin-storage'])
    el<HTMLButtonElement>(id).disabled =
      plugin?.manifest.id !== 'debug-tools' || plugin.state !== 'enabled';
}
async function refreshPlugins() {
  const current = requireClient();
  const response = (await current.request('GET', '/v1/plugins')) as { items: PluginView[] };
  if (current !== client) return;
  plugins = response.items;
  const select = el<HTMLSelectElement>('plugins');
  const previous = select.value;
  select.replaceChildren();
  for (const plugin of plugins) {
    const option = document.createElement('option');
    option.value = plugin.manifest.id;
    option.textContent = plugin.manifest.id + ' · ' + plugin.state;
    select.append(option);
  }
  if (plugins.some((plugin) => plugin.manifest.id === previous)) select.value = previous;
  renderPlugin();
}
async function pluginAction(operation: () => Promise<unknown>) {
  await action(async () => {
    const current = requireClient();
    try {
      const result = await operation();
      if (current === client) el('plugin-result').textContent = JSON.stringify(result, null, 2);
    } catch (cause) {
      if (current !== client) return;
      el('plugin-result').textContent = cause instanceof Error ? cause.message : String(cause);
      throw cause;
    }
  });
}
el('plugins').onchange = renderPlugin;
el('refresh-plugins').onclick = () => void action(refreshPlugins);
for (const verb of ['enable', 'disable', 'save']) {
  el(verb + '-plugin').onclick = () =>
    void pluginAction(async () => {
      const current = requireClient();
      const id = selectedPlugin().manifest.id;
      const result = await current.request(
        'POST',
        '/v1/plugins/' + id + '/' + (verb === 'save' ? 'config' : verb),
        verb === 'save'
          ? { config: JSON.parse(el<HTMLTextAreaElement>('plugin-config').value) }
          : undefined,
      );
      if (current === client) await refreshPlugins();
      return result;
    });
}
el('plugin-status').onclick = () =>
  void pluginAction(() => requireClient().request('GET', '/v1/plugins/debug-tools/http/status'));
el('plugin-push').onclick = () =>
  void pluginAction(() =>
    requireClient().request('POST', '/v1/plugins/debug-tools/http/push', {
      conversationId: requireConversation(),
      messageKey: crypto.randomUUID(),
      text: '开发示例：由插件宿主 API 推送的消息。',
    }),
  );
el('plugin-storage').onclick = () =>
  void pluginAction(async () => {
    const current = requireClient();
    const id = crypto.randomUUID();
    const write = await current.request('POST', '/v1/plugins/debug-tools/http/storage', {
      id,
      expectedRevision: null,
      value: { note: 'plugin storage probe' },
    });
    if (current !== client) return;
    const read = await current.request('GET', '/v1/plugins/debug-tools/http/storage?id=' + id);
    return { id, write, read };
  });
renderPlugin();
void (async () => {
  try {
    const response = await fetch('/dev-config', { cache: 'no-store' });
    if (!response.ok) return;
    const config = (await response.json()) as {
      gatewayUrl: string;
      accounts: typeof localAccounts;
    };
    localAccounts = config.accounts;
    for (const account of localAccounts) {
      const option = document.createElement('option');
      option.value = account.accountId;
      option.textContent = account.accountId;
      el('accounts').append(option);
    }
    el<HTMLSelectElement>('accounts').value = localAccounts[0]?.accountId ?? '';
    input('base-url').value = config.gatewayUrl;
    input('token').placeholder = '本机临时凭据已加载（不落盘）';
    await action(connect);
  } catch {
    /* A standalone static preview can be connected manually. */
  }
})();
