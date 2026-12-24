const messages = {
  preset: ['接入方式', 'Connection mode'],
  presetRemote: [
    '飞书项目远程 MCP（Streamable HTTP / SSE）',
    'Feishu Project Remote MCP (HTTP / SSE)',
  ],
  presetCli: [
    '本地 Meegle / 飞书项目 MCP 客户端（Stdio）',
    'Local Meegle / Feishu Project MCP CLI (Stdio)',
  ],
  url: ['远程 MCP 服务地址', 'Remote MCP URL'],
  urlPlaceholder: [
    'https://project.feishu.cn/mcp_server/v1',
    'https://project.feishu.cn/mcp_server/v1',
  ],
  authMode: ['鉴权方式', 'Authentication'],
  authBearer: ['Bearer / MCP Token', 'Bearer / MCP Token'],
  authHeaders: ['自定义请求头密钥', 'Custom secret headers'],
  authOauth: ['OAuth 2.1 (PKCE)', 'OAuth 2.1 (PKCE)'],
  authNone: ['无鉴权', 'None'],
  token: ['访问令牌（留空保持已保存值）', 'Access token (leave blank to keep saved)'],
  headers: ['请求头密钥（每行 Key=Value）', 'Secret headers (Key=Value per line)'],
  command: ['本机可执行命令', 'Local executable command'],
  args: ['启动参数（每行一个）', 'Arguments (one per line)'],
  userKey: [
    '飞书项目 User Key（仅同步本人工作项时必填）',
    'Feishu Project User Key (required for "only mine")',
  ],
  defaultProjectKey: ['默认空间 Project Key（可选）', 'Default Space Project Key (optional)'],
  pluginId: [
    '插件 ID / App ID（留空保持已保存值）',
    'Plugin ID / App ID (leave blank to keep saved)',
  ],
  pluginSecret: [
    '插件密钥 / App Secret（留空保持已保存值）',
    'Plugin Secret / App Secret (leave blank to keep saved)',
  ],
  allowWrites: [
    '允许当前助手调用写操作工具（创建/修改/流转）',
    'Allow mutating tools (create/update/transition)',
  ],
  allowedWrites: [
    '单独允许的写工具（每行一个）',
    'Individually allowed write tools (one per line)',
  ],
  writeHint: [
    '默认仅允许只读查询。开启后助手可修改飞书项目工作项，执行前仍应核对你的明确确认。',
    'Read-only queries are enabled by default. Enable to let this assistant mutate Feishu Project items.',
  ],
  test: ['测试连接', 'Test connection'],
  save: ['保存配置', 'Save settings'],
  savedSecret: ['已保存密钥', 'Saved secret'],
  loading: ['正在读取飞书项目配置…', 'Loading Feishu Project settings…'],
  authorize: [
    '配置已保存。请点击“连接”完成 OAuth 授权。',
    'Settings saved. Click Connect to authorize with OAuth.',
  ],
  authorizeFirst: [
    '请先保存 OAuth 配置并点击“连接”完成授权。',
    'Save the OAuth settings and click Connect to authorize first.',
  ],
  newTarget: [
    '切换目标或鉴权方式后，请重新填写凭据。',
    'Enter credentials again after changing the target or authentication.',
  ],
  reconnectFailed: [
    '配置已保存，连接失败（{code}）。',
    'Settings saved. Connection failed ({code}).',
  ],
  savedOk: ['配置已保存。', 'Settings saved.'],
  testOk: ['连接成功：发现 {count} 个工具。', 'Connected: {count} tools discovered.'],
  testSyncHint: ['自动识别增量同步工具：{tool}', 'Detected sync query tool: {tool}'],
  err: [
    '操作失败，请检查地址、命令或凭据。',
    'Operation failed. Check endpoint, command, or credentials.',
  ],
  reloadFailed: [
    '无法读取已保存的关注设置，已暂停保存。请刷新页面后重试。',
    'The stored watch settings could not be read, so saving is paused. Reload the page to retry.',
  ],
  syncEnabled: ['启用后台工作项增量同步', 'Enable background work-item sync'],
  syncInterval: ['轮询周期（秒，30–3600）', 'Poll interval (seconds, 30–3600)'],
  syncTool: ['同步查询工具名（留空自动识别）', 'Sync query tool name (auto-detect if blank)'],
  addSpaceTitle: ['添加关注空间', 'Add watched space'],
  projectKey: ['空间 Project Key', 'Space Project Key'],
  spaceLabel: ['显示名称（可选）', 'Display label (optional)'],
  workItemTypes: [
    '工作项类型（逗号分隔，可选，如 story,bug）',
    'Work item types (comma-separated, e.g. story,bug)',
  ],
  viewIds: ['视图 ID（逗号分隔，可选）', 'View IDs (comma-separated, optional)'],
  views: ['视图 {ids}', 'Views {ids}'],
  mql: ['MQL 查询（工具需要时填写）', 'MQL query (if required by the tool)'],
  connectNext: ['配置已保存。请点击“连接”。', 'Settings saved. Click Connect.'],
  syncVerified: ['已验证关注空间查询。', 'Watched space queries verified.'],
  syncUnchecked: [
    '尚未验证同步，请添加关注空间并启用同步后再测试。',
    'Sync unverified. Add watched spaces and enable sync to test.',
  ],
  missing_user_key: ['仅看本人需要 User Key。', 'Only mine requires a User Key.'],
  unsupported_filters: ['无法验证筛选条件。', 'Cannot verify the selected filters.'],
  unsupported_arguments: [
    '请检查查询工具的必填参数和 MQL。',
    'Check required tool arguments and MQL.',
  ],
  incomplete_page: [
    '分页不完整，已保留原基线。',
    'Incomplete results. The previous baseline was kept.',
  ],
  no_sync_tool: ['未找到可用的只读查询工具。', 'No compatible read-only query tool found.'],
  query_failed: ['工作项查询失败。', 'Work item query failed.'],
  onlyMine: ['仅同步我负责的工作项（需 User Key）', 'Only sync items assigned to me'],
  addSpace: ['添加空间', 'Add space'],
  remove: ['移除', 'Remove'],
  emptySpaces: [
    '尚未添加关注空间。添加后首次同步会建立基线，后续仅推送新增和变更。',
    'No watched spaces yet. First sync builds a baseline; subsequent polls emit only changes.',
  ],
  unstructuredHint: [
    '提示：当前 MCP 查询工具返回非结构化文本，建议指定返回 JSON 的查询工具或配合飞书项目 Webhook 推送。',
    'Note: The sync tool returned unstructured text. Choose a structured JSON query tool or pair with a Feishu Project webhook.',
  ],
};

function el(tag, className = '', text = '') {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text) node.textContent = text;
  return node;
}

function parseKeyValueLines(raw) {
  const map = {};
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const eq = trimmed.indexOf('=');
    if (eq <= 0) continue;
    map[trimmed.slice(0, eq).trim()] = trimmed.slice(eq + 1);
  }
  return map;
}

function diagnostics(data, t) {
  return Object.entries(data.syncDiagnostics ?? {})
    .map(
      ([space, reason]) =>
        space +
        ' · ' +
        t(
          reason === 'unstructured_mcp_output'
            ? 'unstructuredHint'
            : Object.hasOwn(messages, reason)
              ? reason
              : 'query_failed',
        ),
    )
    .join(' ');
}

export function mount(host, context) {
  const root = host.attachShadow({ mode: 'open' });
  const isEn = Boolean(context.locale?.startsWith('en'));
  const t = (key, vars) => {
    let text = messages[key][isEn ? 1 : 0];
    if (vars) {
      for (const [k, v] of Object.entries(vars)) text = text.replace(`{${k}}`, String(v));
    }
    return text;
  };
  const post = (body) =>
    context.client.request('POST', '/manage', { ...body, connectionId: 'feishu-project' });

  const style = el('link');
  style.rel = 'stylesheet';
  style.href = new URL('./feishu-project.css', import.meta.url).href;
  root.append(style);

  if (context.contributionId === 'feishu-project-watch') {
    return mountWatch(root, host, context, t, post);
  }
  return mountConnection(root, host, context, t, post);
}

function mountConnection(root, host, context, t, post) {
  const panel = el('section', 'fp-panel');
  const presetSelect = el('select');
  for (const [val, key] of [
    ['remote-mcp', 'presetRemote'],
    ['meegle-cli', 'presetCli'],
  ]) {
    const opt = el('option', '', t(key));
    opt.value = val;
    presetSelect.append(opt);
  }
  const presetField = el('div', 'field');
  presetField.append(el('label', '', t('preset')), presetSelect);

  const urlInput = el('input');
  urlInput.type = 'url';
  urlInput.placeholder = t('urlPlaceholder');
  const urlField = el('div', 'field');
  urlField.append(el('label', '', t('url')), urlInput);

  const authSelect = el('select');
  for (const [val, key] of [
    ['bearer', 'authBearer'],
    ['headers', 'authHeaders'],
    ['oauth', 'authOauth'],
    ['none', 'authNone'],
  ]) {
    const opt = el('option', '', t(key));
    opt.value = val;
    authSelect.append(opt);
  }
  const authField = el('div', 'field');
  authField.append(el('label', '', t('authMode')), authSelect);

  const tokenInput = el('input');
  tokenInput.type = 'password';
  tokenInput.autocomplete = 'off';
  const tokenField = el('div', 'field');
  tokenField.append(el('label', '', t('token')), tokenInput);

  const headersInput = el('textarea');
  const headersField = el('div', 'field');
  headersField.append(el('label', '', t('headers')), headersInput);

  const cmdInput = el('input');
  cmdInput.placeholder = '/path/to/mcp-server';
  const cmdField = el('div', 'field');
  cmdField.append(el('label', '', t('command')), cmdInput);

  const argsInput = el('textarea');
  const argsField = el('div', 'field');
  argsField.append(el('label', '', t('args')), argsInput);

  const pluginIdInput = el('input');
  const pluginIdField = el('div', 'field');
  pluginIdField.append(el('label', '', t('pluginId')), pluginIdInput);

  const pluginSecretInput = el('input');
  pluginSecretInput.type = 'password';
  pluginSecretInput.autocomplete = 'off';
  const pluginSecretField = el('div', 'field');
  pluginSecretField.append(el('label', '', t('pluginSecret')), pluginSecretInput);

  const userKeyInput = el('input');
  const userKeyField = el('div', 'field');
  userKeyField.append(el('label', '', t('userKey')), userKeyInput);

  const defaultSpaceInput = el('input');
  const defaultSpaceField = el('div', 'field');
  defaultSpaceField.append(el('label', '', t('defaultProjectKey')), defaultSpaceInput);

  const writeRow = el('div', 'row');
  const writeCheck = el('input');
  writeCheck.type = 'checkbox';
  const writeSlot = el('slot');
  writeSlot.name = 'fp-writes';
  const writeSpan = el('span');
  writeSpan.slot = 'fp-writes';
  writeSpan.append(writeCheck);
  host.append(writeSpan);
  const writeSwitch = context.mountSwitch?.(writeCheck, t('allowWrites'));
  writeRow.append(el('span', '', t('allowWrites')), writeSlot);

  const allowedWrites = el('textarea');
  const allowedField = el('div', 'field');
  allowedField.append(el('label', '', t('allowedWrites')), allowedWrites);
  allowedField.hidden = true;

  const actions = el('div', 'actions');
  const testBtn = el('button', '', t('test'));
  const saveBtn = el('button', 'primary', t('save'));
  actions.append(testBtn, saveBtn);

  const status = el('p', 'feedback', t('loading'));
  status.setAttribute('role', 'status');

  panel.append(
    presetField,
    urlField,
    authField,
    cmdField,
    argsField,
    userKeyField,
    tokenField,
    headersField,
    pluginIdField,
    pluginSecretField,
    defaultSpaceField,
    writeRow,
    allowedField,
    el('p', 'hint', t('writeHint')),
    actions,
    status,
  );
  root.append(panel);

  let savedConfig = {};
  let savedHeaderNames = [];
  function targetChanged() {
    for (const field of [tokenInput, headersInput, pluginIdInput, pluginSecretInput]) {
      field.value = '';
      field.placeholder = '';
    }
    savedHeaderNames = [];
    writeCheck.checked = false;
    writeSwitch?.update();
    allowedWrites.value = '';
    allowedField.hidden = true;
    if (savedConfig.configured) status.textContent = t('newTarget');
    syncVisibility();
  }
  for (const field of [urlInput, cmdInput, argsInput, userKeyInput])
    field.addEventListener('input', targetChanged);
  for (const field of [presetSelect, authSelect]) field.addEventListener('change', targetChanged);
  let savedWatch = { watchedSpaces: [], syncEnabled: true, syncIntervalSeconds: 120 };

  function syncVisibility() {
    const isCli = presetSelect.value === 'meegle-cli';
    urlField.hidden = isCli;
    authField.hidden = isCli;
    tokenField.hidden = isCli || authSelect.value !== 'bearer';
    headersField.hidden = isCli || authSelect.value !== 'headers';
    cmdField.hidden = !isCli;
    argsField.hidden = !isCli;
    pluginIdField.hidden = !isCli;
    pluginSecretField.hidden = !isCli;
  }

  presetSelect.onchange = syncVisibility;
  authSelect.onchange = syncVisibility;

  function setBusy(busy) {
    for (const c of panel.querySelectorAll('input,select,textarea,button')) c.disabled = busy;
    writeCheck.disabled = busy;
    writeSwitch?.update();
  }

  function feedback(msg, tone = 'default') {
    status.textContent = msg;
    if (context.showFeedback && msg) context.showFeedback(status, msg, tone, tone === 'danger');
  }

  function buildPayload({ includeWatch = false } = {}) {
    const isCli = presetSelect.value === 'meegle-cli';
    let transport = isCli
      ? {
          type: 'stdio',
          command: cmdInput.value.trim(),
          args: argsInput.value
            .split(/\r?\n/)
            .map((line) => line.trim())
            .filter(Boolean),
        }
      : {
          type: 'streamable-http',
          url: urlInput.value.trim(),
        };
    const previous = savedConfig.transport;
    if (
      previous &&
      (transport.type === 'stdio'
        ? previous.type === 'stdio' &&
          previous.command === transport.command &&
          JSON.stringify(previous.args ?? []) === JSON.stringify(transport.args)
        : previous.url === transport.url && previous.type !== 'stdio')
    )
      transport = previous;
    const secretHeaders = parseKeyValueLines(headersInput.value);
    const headerNames = [...new Set([...savedHeaderNames, ...Object.keys(secretHeaders)])];
    let auth = isCli
      ? { mode: 'none' }
      : authSelect.value === 'headers'
        ? { mode: 'headers', secretHeaderNames: headerNames }
        : { mode: authSelect.value };

    if (auth.mode === 'oauth' && savedConfig.auth?.mode === 'oauth' && transport === previous)
      auth = savedConfig.auth;
    const secrets = {};
    if (auth.mode === 'bearer' && tokenInput.value) secrets.bearerToken = tokenInput.value;
    if (auth.mode === 'headers' && Object.keys(secretHeaders).length)
      secrets.secretHeaders = secretHeaders;
    if (isCli && pluginIdInput.value) secrets.pluginId = pluginIdInput.value;
    if (isCli && pluginSecretInput.value) secrets.pluginSecret = pluginSecretInput.value;

    return {
      config: {
        preset: presetSelect.value,
        transport,
        auth,
        ...(userKeyInput.value.trim() ? { userKey: userKeyInput.value.trim() } : {}),
        ...(defaultSpaceInput.value.trim()
          ? { defaultProjectKey: defaultSpaceInput.value.trim() }
          : {}),
        allowWriteTools: writeCheck.checked,
        allowedWriteTools: allowedWrites.value
          .split(/\r?\n/)
          .map((name) => name.trim())
          .filter(Boolean),
        ...(savedConfig.requestTimeoutMs ? { requestTimeoutMs: savedConfig.requestTimeoutMs } : {}),
        // The watch form saves these separately, so saving the connection must not
        // send a snapshot that could be older than the stored settings.
        ...(includeWatch
          ? {
              watchedSpaces: savedWatch.watchedSpaces,
              syncEnabled: savedWatch.syncEnabled,
              syncIntervalSeconds: savedWatch.syncIntervalSeconds,
              ...(savedWatch.syncToolName ? { syncToolName: savedWatch.syncToolName } : {}),
            }
          : {}),
      },
      ...(Object.keys(secrets).length ? { secrets } : {}),
    };
  }

  async function load() {
    setBusy(true);
    try {
      const data = await post({ action: 'get_config' });
      if (context.signal.aborted) return;
      presetSelect.value = data.preset ?? 'remote-mcp';
      if (data.transport?.type === 'stdio') {
        cmdInput.value = data.transport.command ?? '';
        argsInput.value = (data.transport.args ?? []).join('\n');
      } else if (data.transport?.url) {
        urlInput.value = data.transport.url;
      }
      if (data.auth?.mode) authSelect.value = data.auth.mode;
      userKeyInput.value = data.userKey ?? '';
      defaultSpaceInput.value = data.defaultProjectKey ?? '';
      writeCheck.checked = Boolean(data.allowWriteTools);
      allowedWrites.value = (data.allowedWriteTools ?? []).join('\n');
      allowedField.hidden = !allowedWrites.value;
      savedConfig = data;
      savedHeaderNames = data.auth?.secretHeaderNames ?? data.secrets?.secretHeaderNames ?? [];
      savedWatch = {
        watchedSpaces: data.watchedSpaces ?? [],
        syncEnabled: data.syncEnabled ?? true,
        syncIntervalSeconds: data.syncIntervalSeconds ?? 120,
        syncToolName: data.syncToolName,
      };
      if (data.secrets?.hasBearerToken) tokenInput.placeholder = t('savedSecret');
      if (data.secrets?.hasPluginId) pluginIdInput.placeholder = t('savedSecret');
      if (data.secrets?.hasPluginSecret) pluginSecretInput.placeholder = t('savedSecret');
      syncVisibility();
      status.textContent = diagnostics(data, t);
    } catch {
      if (!context.signal.aborted) feedback(t('err'), 'danger');
    } finally {
      if (!context.signal.aborted) setBusy(false);
    }
  }

  testBtn.onclick = async () => {
    setBusy(true);
    try {
      const res = await post({
        action: 'test_connection',
        ...buildPayload({ includeWatch: true }),
      });
      if (context.signal.aborted) return;
      const parts = [t('testOk', { count: res.toolCount ?? 0 })];
      if (res.detectedSyncTool) parts.push(t('testSyncHint', { tool: res.detectedSyncTool }));
      if (res.ok === false) return feedback(diagnostics(res, t) || t('err'), 'danger');
      parts.push(res.syncVerified ? t('syncVerified') : t('syncUnchecked'));
      feedback(parts.join(' '));
    } catch {
      if (!context.signal.aborted)
        feedback(
          t(
            presetSelect.value !== 'meegle-cli' && authSelect.value === 'oauth'
              ? 'authorizeFirst'
              : 'err',
          ),
          'danger',
        );
    } finally {
      if (!context.signal.aborted) setBusy(false);
    }
  };

  saveBtn.onclick = async () => {
    setBusy(true);
    try {
      const res = await post({ action: 'save_config', ...buildPayload() });
      if (context.signal.aborted) return;
      tokenInput.value = '';
      headersInput.value = '';
      pluginIdInput.value = '';
      pluginSecretInput.value = '';
      savedConfig = res;
      savedHeaderNames = res.auth?.secretHeaderNames ?? res.secrets?.secretHeaderNames ?? [];
      savedWatch = {
        watchedSpaces: res.watchedSpaces ?? [],
        syncEnabled: res.syncEnabled ?? true,
        syncIntervalSeconds: res.syncIntervalSeconds ?? 120,
        syncToolName: res.syncToolName,
      };
      if (
        !res.connected &&
        res.auth?.mode === 'oauth' &&
        (!res.lastError || res.lastError === 'unauthorized')
      )
        feedback(t('authorize'));
      else if (res.lastError) feedback(t('reconnectFailed', { code: res.lastError }), 'danger');
      else feedback(res.connected ? t('savedOk') : t('connectNext'));
    } catch {
      if (!context.signal.aborted) feedback(t('err'), 'danger');
    } finally {
      if (!context.signal.aborted) setBusy(false);
    }
  };

  syncVisibility();
  void load();
  return {
    unmount() {
      writeSwitch?.unmount();
      host.replaceChildren();
      root.replaceChildren();
    },
  };
}

function mountWatch(root, host, context, t, post) {
  const panel = el('section', 'fp-panel');

  const syncRow = el('div', 'row');
  const syncCheck = el('input');
  syncCheck.type = 'checkbox';
  const syncSlot = el('slot');
  syncSlot.name = 'fp-sync';
  const syncSpan = el('span');
  syncSpan.slot = 'fp-sync';
  syncSpan.append(syncCheck);
  host.append(syncSpan);
  const syncSwitch = context.mountSwitch?.(syncCheck, t('syncEnabled'));
  syncRow.append(el('span', '', t('syncEnabled')), syncSlot);

  const intervalInput = el('input');
  intervalInput.type = 'number';
  intervalInput.min = '30';
  intervalInput.max = '3600';
  intervalInput.value = '120';
  const intervalField = el('div', 'field');
  intervalField.append(el('label', '', t('syncInterval')), intervalInput);

  const syncToolInput = el('input');
  const syncToolField = el('div', 'field');
  syncToolField.append(el('label', '', t('syncTool')), syncToolInput);

  const keyInput = el('input');
  const keyField = el('div', 'field');
  keyField.append(el('label', '', t('projectKey')), keyInput);

  const labelInput = el('input');
  const labelField = el('div', 'field');
  labelField.append(el('label', '', t('spaceLabel')), labelInput);

  const typesInput = el('input');
  const typesField = el('div', 'field');
  typesField.append(el('label', '', t('workItemTypes')), typesInput);

  const viewsInput = el('input');
  const viewsField = el('div', 'field');
  viewsField.append(el('label', '', t('viewIds')), viewsInput);
  const mqlInput = el('input');
  const mqlField = el('div', 'field');
  mqlField.append(el('label', '', t('mql')), mqlInput);
  const onlyMineLabel = el('label', 'row');
  const onlyMineCheck = el('input');
  onlyMineCheck.type = 'checkbox';
  onlyMineCheck.checked = true;
  onlyMineLabel.append(el('span', '', t('onlyMine')), onlyMineCheck);

  const addBtn = el('button', 'primary', t('addSpace'));
  const saveSyncBtn = el('button', '', t('save'));
  const actions = el('div', 'actions');
  actions.append(addBtn, saveSyncBtn);

  const list = el('ul', 'space-list');
  const status = el('p', 'feedback', t('loading'));
  status.setAttribute('role', 'status');

  panel.append(
    syncRow,
    intervalField,
    syncToolField,
    el('h4', '', t('addSpaceTitle')),
    keyField,
    labelField,
    typesField,
    viewsField,
    mqlField,
    onlyMineLabel,
    actions,
    list,
    status,
  );
  root.append(panel);

  let spaces = [];
  /** True while `spaces` matches the stored settings, so a save can start from it. */
  let readable = false;

  function setBusy(busy) {
    for (const c of panel.querySelectorAll('input,button')) c.disabled = busy;
    syncCheck.disabled = busy;
    syncSwitch?.update();
  }

  function renderSpaces() {
    list.replaceChildren();
    if (!spaces.length) {
      list.append(el('p', 'hint', t('emptySpaces')));
      return;
    }
    for (const space of spaces) {
      const li = el('li', 'space-item');
      const info = el('div');
      info.append(
        el('div', '', space.label ? `${space.label} (${space.projectKey})` : space.projectKey),
        el(
          'div',
          'space-meta',
          [
            space.onlyMine ? t('onlyMine') : '',
            space.viewIds?.length ? t('views', { ids: space.viewIds.join(', ') }) : '',
            space.mql ?? '',
            space.workItemTypes?.length ? space.workItemTypes.join(', ') : '',
          ]
            .filter(Boolean)
            .join(' · '),
        ),
      );
      const rm = el('button', '', t('remove'));
      rm.onclick = () => {
        void persistWatch(spaces.filter((s) => s.projectKey !== space.projectKey));
      };
      li.append(info, rm);
      list.append(li);
    }
  }

  /** The stored settings are the only state a save may start from. */
  function adopt(data) {
    readable = true;
    spaces = data.watchedSpaces ?? [];
    syncCheck.checked = data.syncEnabled ?? true;
    intervalInput.value = String(data.syncIntervalSeconds ?? 120);
    syncToolInput.value = data.syncToolName ?? '';
    renderSpaces();
  }

  async function reload() {
    const data = await post({ action: 'get_config' });
    if (context.signal.aborted) return;
    adopt(data);
    status.textContent = diagnostics(data, t);
  }

  /**
   * Save `candidate` and adopt the stored result only after the server confirms
   * it. The worker restarts after the settings are written, so a failed save
   * may still have replaced the stored list; reload it instead of keeping a
   * candidate the server never accepted or a list it no longer holds.
   */
  async function persistWatch(candidate) {
    if (!readable) return false;
    setBusy(true);
    let settled = false;
    try {
      const res = await post({
        action: 'save_watch',
        watchedSpaces: candidate,
        syncEnabled: syncCheck.checked,
        syncIntervalSeconds: Math.min(
          3600,
          Math.max(30, Math.round(Number(intervalInput.value)) || 120),
        ),
        syncToolName: syncToolInput.value.trim(),
      });
      if (context.signal.aborted) return false;
      adopt(res);
      status.textContent = t('savedOk');
      settled = true;
      return true;
    } catch {
      if (context.signal.aborted) return false;
      try {
        await reload();
      } catch {
        readable = false;
        if (!context.signal.aborted) {
          status.textContent = t('reloadFailed');
          context.showFeedback?.(status, t('reloadFailed'), 'danger', true);
        }
        return false;
      }
      if (context.signal.aborted) return false;
      status.textContent = t('err');
      context.showFeedback?.(status, t('err'), 'danger', true);
      settled = true;
      return false;
    } finally {
      if (settled && !context.signal.aborted) setBusy(false);
    }
  }

  addBtn.onclick = () => {
    const projectKey = keyInput.value.trim();
    if (!projectKey) return;
    const viewIds = [
      ...new Set(
        viewsInput.value
          .split(/[,，]/)
          .map((id) => id.trim())
          .filter(Boolean),
      ),
    ];
    const workItemTypes = typesInput.value
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    const candidate = [
      ...spaces.filter((s) => s.projectKey !== projectKey),
      {
        projectKey,
        ...(labelInput.value.trim() ? { label: labelInput.value.trim() } : {}),
        ...(workItemTypes.length ? { workItemTypes } : {}),
        ...(viewIds.length ? { viewIds } : {}),
        ...(mqlInput.value.trim() ? { mql: mqlInput.value.trim() } : {}),
        onlyMine: onlyMineCheck.checked,
      },
    ];
    void persistWatch(candidate).then((saved) => {
      if (!saved) return;
      keyInput.value = '';
      labelInput.value = '';
      typesInput.value = '';
      viewsInput.value = '';
      mqlInput.value = '';
    });
  };

  saveSyncBtn.onclick = () => void persistWatch(spaces);

  void (async () => {
    setBusy(true);
    try {
      await reload();
      if (!context.signal.aborted) setBusy(false);
    } catch {
      if (context.signal.aborted) return;
      // Saving from an unread list would overwrite the stored spaces, so the
      // controls stay disabled until the settings can be read.
      status.textContent = t('reloadFailed');
      context.showFeedback?.(status, t('reloadFailed'), 'danger', true);
    }
  })();

  return {
    unmount() {
      syncSwitch?.unmount();
      host.replaceChildren();
      root.replaceChildren();
    },
  };
}
