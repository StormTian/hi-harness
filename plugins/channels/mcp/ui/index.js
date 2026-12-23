const messages = {
  transport: ['传输协议', 'Transport'],
  http: ['远程 Streamable HTTP（自动回退 SSE）', 'Remote Streamable HTTP (SSE fallback)'],
  sse: ['远程 Legacy SSE', 'Remote Legacy SSE'],
  stdio: ['本地 Stdio 命令行', 'Local Stdio CLI'],
  url: ['服务端 URL', 'Server URL'],
  urlPlaceholder: ['https://example.com/mcp', 'https://example.com/mcp'],
  command: ['可执行命令', 'Command'],
  commandPlaceholder: ['例如 meegle-mcp-cli 或 npx', 'e.g. meegle-mcp-cli or npx'],
  args: ['启动参数（每行一个）', 'Arguments (one per line)'],
  cwd: ['工作目录（可选）', 'Working directory (optional)'],
  authMode: ['鉴权方式', 'Authentication'],
  authNone: ['无鉴权', 'None'],
  authBearer: ['Bearer 令牌', 'Bearer token'],
  authHeaders: ['自定义密钥请求头', 'Secret headers'],
  authOauth: ['OAuth 2.1 (PKCE)', 'OAuth 2.1 (PKCE)'],
  bearerToken: ['Bearer Token（留空保持已保存值）', 'Bearer token (leave blank to keep saved)'],
  secretHeaders: [
    '密钥请求头（每行 Key=Value；填 KEY= 删除已保存项）',
    'Secret headers (Key=Value per line; KEY= deletes a saved one)',
  ],
  secretEnv: [
    '环境变量密钥（每行 KEY=VALUE，留空保持已保存值）',
    'Secret environment variables (KEY=VALUE per line)',
  ],
  oauthClientId: ['OAuth Client ID（可选）', 'OAuth Client ID (optional)'],
  oauthAuthorizeUrl: [
    'OAuth 授权地址（留空自动发现）',
    'OAuth authorize URL (auto-discover if blank)',
  ],
  oauthTokenUrl: ['OAuth Token 地址（留空自动发现）', 'OAuth token URL (auto-discover if blank)'],
  allowWrites: ['允许调用写操作/变更类工具', 'Allow write / mutating tools'],
  writeHint: [
    '默认仅开放只读工具。开启后，模型可通过 connections_execute 调用写操作工具。',
    'Read-only tools are enabled by default. Turn on to allow mutating tools via connections_execute.',
  ],
  test: ['测试连接', 'Test connection'],
  save: ['保存并连接', 'Save & connect'],
  savedSecret: ['已保存密钥', 'Saved secret'],
  loading: ['正在读取配置…', 'Loading configuration…'],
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
  savedOk: ['配置已保存。', 'Configuration saved.'],
  connectedOk: ['连接成功，发现 {count} 个工具。', 'Connected. Discovered {count} tools.'],
  testOk: ['测试成功：发现 {count} 个工具。', 'Connection verified: {count} tools available.'],
  saveErr: [
    '保存或连接失败，请检查配置与凭据。',
    'Failed to save or connect. Check settings and credentials.',
  ],
  testErr: [
    '连接测试失败，请检查地址、命令或令牌。',
    'Connection test failed. Check endpoint, command, or token.',
  ],
  toolsTitle: ['已发现工具', 'Discovered tools'],
  readTag: ['只读', 'Read'],
  writeTag: ['写入', 'Write'],
  disabledTag: ['未启用', 'Disabled'],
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
    const key = trimmed.slice(0, eq).trim();
    const val = trimmed.slice(eq + 1);
    if (key) map[key] = val;
  }
  return map;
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
    context.client.request('POST', '/manage', { ...body, connectionId: context.connectionId });

  const style = el('link');
  style.rel = 'stylesheet';
  style.href = new URL('./mcp.css', import.meta.url).href;
  root.append(style);

  const panel = el('section', 'mcp-panel');
  const transportField = el('div', 'field');
  const transportSelect = el('select');
  for (const [value, key] of [
    ['streamable-http', 'http'],
    ['sse', 'sse'],
    ['stdio', 'stdio'],
  ]) {
    const opt = el('option', '', t(key));
    opt.value = value;
    transportSelect.append(opt);
  }
  transportField.append(el('label', '', t('transport')), transportSelect);

  const urlField = el('div', 'field');
  const urlInput = el('input');
  urlInput.type = 'url';
  urlInput.placeholder = t('urlPlaceholder');
  urlField.append(el('label', '', t('url')), urlInput);

  const cmdField = el('div', 'field');
  const cmdInput = el('input');
  cmdInput.placeholder = t('commandPlaceholder');
  cmdField.append(el('label', '', t('command')), cmdInput);

  const argsField = el('div', 'field');
  const argsInput = el('textarea');
  argsField.append(el('label', '', t('args')), argsInput);

  const cwdField = el('div', 'field');
  const cwdInput = el('input');
  cwdField.append(el('label', '', t('cwd')), cwdInput);

  const authField = el('div', 'field');
  const authSelect = el('select');
  for (const [value, key] of [
    ['none', 'authNone'],
    ['bearer', 'authBearer'],
    ['headers', 'authHeaders'],
    ['oauth', 'authOauth'],
  ]) {
    const opt = el('option', '', t(key));
    opt.value = value;
    authSelect.append(opt);
  }
  authField.append(el('label', '', t('authMode')), authSelect);

  const bearerField = el('div', 'field');
  const bearerInput = el('input');
  bearerInput.type = 'password';
  bearerInput.autocomplete = 'off';
  bearerField.append(el('label', '', t('bearerToken')), bearerInput);

  const headersField = el('div', 'field');
  const headersInput = el('textarea');
  headersField.append(el('label', '', t('secretHeaders')), headersInput);

  const envField = el('div', 'field');
  const envInput = el('textarea');
  envField.append(el('label', '', t('secretEnv')), envInput);

  const oauthWrap = el('div', 'mcp-panel');
  const oauthClientInput = el('input');
  const oauthAuthInput = el('input');
  const oauthTokenInput = el('input');
  for (const [labelKey, input] of [
    ['oauthClientId', oauthClientInput],
    ['oauthAuthorizeUrl', oauthAuthInput],
    ['oauthTokenUrl', oauthTokenInput],
  ]) {
    const f = el('div', 'field');
    f.append(el('label', '', t(labelKey)), input);
    oauthWrap.append(f);
  }

  const writeRow = el('div', 'row');
  const writeCheck = el('input');
  writeCheck.type = 'checkbox';
  const writeSlot = el('slot');
  writeSlot.name = 'allow-writes';
  const writeSpan = el('span');
  writeSpan.slot = 'allow-writes';
  writeSpan.append(writeCheck);
  host.append(writeSpan);
  const writeSwitch = context.mountSwitch?.(writeCheck, t('allowWrites'));
  writeRow.append(el('span', '', t('allowWrites')), writeSlot);

  const actions = el('div', 'actions');
  const testBtn = el('button', '', t('test'));
  const saveBtn = el('button', 'primary', t('save'));
  actions.append(testBtn, saveBtn);

  const status = el('p', 'feedback', t('loading'));
  status.setAttribute('role', 'status');

  const toolsHeading = el('p', 'hint', '');
  const toolsList = el('ul', 'tools');

  panel.append(
    transportField,
    urlField,
    cmdField,
    argsField,
    cwdField,
    authField,
    bearerField,
    headersField,
    oauthWrap,
    envField,
    writeRow,
    el('p', 'hint', t('writeHint')),
    actions,
    status,
    toolsHeading,
    toolsList,
  );
  root.append(panel);

  let savedConfig = {};
  // The baseline from the last load or save. It survives edits because only the
  // final target decides whether the host keeps the stored credentials.
  let savedSecretHeaderNames = [];
  // The switch state the user last chose, or the saved one. A target edit clears
  // the switch without changing this, so a reverted edit restores it.
  let writeChoice = false;
  writeCheck.addEventListener('change', () => {
    writeChoice = writeCheck.checked;
  });

  function currentTransport() {
    const type = transportSelect.value;
    if (type !== 'stdio')
      return {
        type,
        url: urlInput.value.trim(),
      };
    return {
      type: 'stdio',
      command: cmdInput.value.trim(),
      args: argsInput.value
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean),
      ...(cwdInput.value.trim() ? { cwd: cwdInput.value.trim() } : {}),
    };
  }

  function currentAuthMode() {
    return transportSelect.value === 'stdio' ? 'none' : authSelect.value;
  }

  /** Whether the fields still describe the saved routing. */
  function sameSavedTransport() {
    const previous = savedConfig.transport;
    if (!previous) return false;
    const transport = currentTransport();
    return transport.type === 'stdio'
      ? previous.type === 'stdio' &&
          previous.command === transport.command &&
          JSON.stringify(previous.args ?? []) === JSON.stringify(transport.args) &&
          previous.cwd === transport.cwd
      : previous.url === transport.url && previous.type === transport.type;
  }

  /**
   * The host keeps the stored credentials while the final target and
   * authentication mode still identify the saved connection, which is its
   * sameMcpTarget rule.
   */
  function identifiesSavedConnection() {
    return sameSavedTransport() && currentAuthMode() === (savedConfig.auth?.mode ?? 'none');
  }

  /**
   * The switch shows what Save submits: the remembered choice while the fields
   * still identify the saved connection, and a cleared switch for a real change
   * that asks for a new decision.
   */
  function syncWriteAccess() {
    writeCheck.checked = identifiesSavedConnection() ? writeChoice : false;
    writeSwitch?.update();
  }

  function targetChanged() {
    for (const field of [bearerInput, headersInput, envInput]) {
      field.value = '';
      field.placeholder = '';
    }
    syncWriteAccess();
    if (savedConfig.configured) status.textContent = t('newTarget');
    syncVisibility();
  }
  for (const field of [urlInput, cmdInput, argsInput, cwdInput])
    field.addEventListener('input', targetChanged);
  for (const field of [transportSelect, authSelect])
    field.addEventListener('change', targetChanged);

  function syncVisibility() {
    const isStdio = transportSelect.value === 'stdio';
    urlField.hidden = isStdio;
    authField.hidden = isStdio;
    cmdField.hidden = !isStdio;
    argsField.hidden = !isStdio;
    cwdField.hidden = !isStdio;
    envField.hidden = !isStdio;
    bearerField.hidden = isStdio || authSelect.value !== 'bearer';
    headersField.hidden = isStdio || authSelect.value !== 'headers';
    oauthWrap.hidden = isStdio || authSelect.value !== 'oauth';
  }

  transportSelect.onchange = syncVisibility;
  authSelect.onchange = syncVisibility;

  function setBusy(busy) {
    for (const control of panel.querySelectorAll('input,select,textarea,button')) {
      control.disabled = busy;
    }
    writeCheck.disabled = busy;
    writeSwitch?.update();
  }

  function feedback(message, tone = 'default') {
    status.textContent = message;
    if (context.showFeedback && message) {
      context.showFeedback(status, message, tone, tone === 'danger');
    }
  }

  function renderTools(tools) {
    toolsList.replaceChildren();
    if (!tools || tools.length === 0) {
      toolsHeading.textContent = '';
      return;
    }
    toolsHeading.textContent = `${t('toolsTitle')} (${tools.length})`;
    for (const tool of tools) {
      const li = el('li', 'tool-item');
      const head = el('div', 'tool-head');
      const tag = el(
        'span',
        'tag',
        !tool.enabled ? t('disabledTag') : tool.access === 'write' ? t('writeTag') : t('readTag'),
      );
      head.append(el('span', '', tool.name), tag);
      li.append(head);
      if (tool.description) li.append(el('p', 'tool-desc', tool.description));
      toolsList.append(li);
    }
  }

  function buildPayload() {
    const type = transportSelect.value;
    const previous = savedConfig.transport;
    // Sending the saved object keeps the host's deep target comparison satisfied.
    const sameTransport = sameSavedTransport();
    const transport = sameTransport ? previous : currentTransport();
    // The host keeps the stored credentials while the final target and
    // authentication mode still identify the saved connection, so an edit that
    // was reverted keeps the saved names as the baseline of the required list.
    // Only a save that still uses header authentication sends that list.
    const keepsSavedHeaderNames = sameTransport && savedConfig.auth?.mode === 'headers';
    const secretHeaders = parseKeyValueLines(headersInput.value);
    const secretEnv = parseKeyValueLines(envInput.value);
    // An empty value deletes a saved header, so it must leave the required list too.
    const deletedHeaders = new Set(
      Object.keys(secretHeaders).filter((name) => secretHeaders[name] === ''),
    );
    const headerNames = [
      ...new Set([
        ...(keepsSavedHeaderNames ? savedSecretHeaderNames : []),
        ...Object.keys(secretHeaders),
      ]),
    ].filter((name) => !deletedHeaders.has(name));

    let auth = { mode: 'none' };
    if (type !== 'stdio') {
      if (authSelect.value === 'bearer') auth = { mode: 'bearer' };
      else if (authSelect.value === 'headers') {
        auth = { mode: 'headers', secretHeaderNames: headerNames };
      } else if (authSelect.value === 'oauth') {
        auth = {
          ...(sameTransport && savedConfig.auth?.mode === 'oauth'
            ? { scopes: savedConfig.auth.scopes, resource: savedConfig.auth.resource }
            : {}),
          mode: 'oauth',
          ...(oauthClientInput.value.trim() ? { clientId: oauthClientInput.value.trim() } : {}),
          ...(oauthAuthInput.value.trim() ? { authorizeUrl: oauthAuthInput.value.trim() } : {}),
          ...(oauthTokenInput.value.trim() ? { tokenUrl: oauthTokenInput.value.trim() } : {}),
        };
      }
    }

    const secrets = {};
    if (auth.mode === 'bearer' && bearerInput.value) secrets.bearerToken = bearerInput.value;
    if (auth.mode === 'headers' && Object.keys(secretHeaders).length)
      secrets.secretHeaders = secretHeaders;
    if (type === 'stdio' && Object.keys(secretEnv).length) secrets.secretEnv = secretEnv;

    // Save submits the switch the user sees. syncWriteAccess keeps that switch
    // on the last choice while the final target and authentication mode still
    // identify the saved connection, which is the host's sameMcpTarget rule,
    // and clears it for a real change that asks for a new decision.
    return {
      config: {
        transport,
        auth,
        allowWriteTools: writeCheck.checked,
        ...(savedConfig.requestTimeoutMs ? { requestTimeoutMs: savedConfig.requestTimeoutMs } : {}),
      },
      ...(Object.keys(secrets).length ? { secrets } : {}),
    };
  }

  async function load() {
    setBusy(true);
    try {
      const data = await post({ action: 'get_config' });
      if (context.signal.aborted) return;
      if (data.transport) {
        transportSelect.value = data.transport.type;
        if (data.transport.type === 'stdio') {
          cmdInput.value = data.transport.command ?? '';
          argsInput.value = (data.transport.args ?? []).join('\n');
          cwdInput.value = data.transport.cwd ?? '';
        } else {
          urlInput.value = data.transport.url ?? '';
        }
      }
      if (data.auth) {
        authSelect.value = data.auth.mode;
        if (data.auth.mode === 'oauth') {
          oauthClientInput.value = data.auth.clientId ?? '';
          oauthAuthInput.value = data.auth.authorizeUrl ?? '';
          oauthTokenInput.value = data.auth.tokenUrl ?? '';
        }
      }
      savedConfig = data;
      savedSecretHeaderNames =
        data.auth?.secretHeaderNames ?? data.secrets?.secretHeaderNames ?? [];
      if (data.secrets?.hasBearerToken) bearerInput.placeholder = t('savedSecret');
      writeCheck.checked = Boolean(data.allowWriteTools);
      writeChoice = writeCheck.checked;
      syncVisibility();
      status.textContent = '';
      if (data.connected) {
        const listed = await post({ action: 'list_tools' });
        if (!context.signal.aborted) renderTools(listed.tools);
      }
    } catch {
      if (!context.signal.aborted) feedback(t('saveErr'), 'danger');
    } finally {
      if (!context.signal.aborted) setBusy(false);
    }
  }

  testBtn.onclick = async () => {
    setBusy(true);
    try {
      const res = await post({ action: 'test_connection', ...buildPayload() });
      if (context.signal.aborted) return;
      renderTools(res.tools);
      feedback(t('testOk', { count: res.toolCount ?? 0 }));
    } catch {
      if (!context.signal.aborted)
        feedback(
          t(
            transportSelect.value !== 'stdio' && authSelect.value === 'oauth'
              ? 'authorizeFirst'
              : 'testErr',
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
      const payload = buildPayload();
      const res = await post({ action: 'save_config', ...payload });
      if (context.signal.aborted) return;
      bearerInput.value = '';
      headersInput.value = '';
      envInput.value = '';
      savedConfig = res;
      savedSecretHeaderNames = res.auth?.secretHeaderNames ?? res.secrets?.secretHeaderNames ?? [];
      // The saved value is authoritative, so the switch shows what the host kept.
      writeCheck.checked =
        typeof res.allowWriteTools === 'boolean'
          ? res.allowWriteTools
          : payload.config.allowWriteTools;
      writeChoice = writeCheck.checked;
      writeSwitch?.update();
      if (res.connected) {
        const listed = await post({ action: 'list_tools' });
        if (!context.signal.aborted) {
          renderTools(listed.tools);
          feedback(t('connectedOk', { count: (listed.tools ?? []).length }));
        }
      } else {
        renderTools([]);
        if (res.lastError === 'unauthorized' && res.auth?.mode === 'oauth')
          feedback(t('authorize'));
        else
          feedback(
            res.lastError ? t('reconnectFailed', { code: res.lastError }) : t('savedOk'),
            res.lastError ? 'danger' : 'default',
          );
      }
    } catch {
      if (!context.signal.aborted) feedback(t('saveErr'), 'danger');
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
