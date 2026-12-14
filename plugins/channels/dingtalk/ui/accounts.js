export function accountsPanel(element, context) {
  const text = (zh, en) => (context.locale === 'en' ? en : zh);
  let status,
    progress,
    problem,
    retry,
    confirming,
    backgroundRead,
    timer,
    busy = false;
  function button(label, action, className = 'pill') {
    const button = document.createElement('button');
    button.textContent = label;
    button.onclick = action;
    button.className = className;
    return button;
  }
  function refreshAuthorizationButton(accountId) {
    const label = text('刷新授权状态', 'Refresh authorization status');
    const control = button('', () => run('refreshAccount', accountId), 'icon-button');
    control.type = 'button';
    control.title = label;
    control.setAttribute('aria-label', label);
    const ns = 'http://www.w3.org/2000/svg';
    const icon = document.createElementNS(ns, 'svg');
    icon.setAttribute('viewBox', '0 0 24 24');
    icon.setAttribute('aria-hidden', 'true');
    const path = document.createElementNS(ns, 'path');
    path.setAttribute(
      'd',
      'M20 7v5h-5M4 17v-5h5M5.3 8a7.5 7.5 0 0 1 12.3-2L20 9m-1.3 7a7.5 7.5 0 0 1-12.3 2L4 15',
    );
    icon.append(path);
    control.append(icon);
    return control;
  }
  function paragraph(value) {
    const p = document.createElement('p');
    p.textContent = value;
    return p;
  }
  const failures = {
    dingtalk_channel_failed: [
      '未能同步钉钉连接状态。',
      'Could not update the DingTalk connection.',
    ],
    dingtalk_download_timeout: [
      '连接组件下载超时，请重试。',
      'The connection component download timed out.',
    ],
    dingtalk_login_timeout: [
      '等待浏览器授权超时，请重新连接。',
      'Browser authorization timed out. Connect again.',
    ],
    dingtalk_status_timeout: ['读取账号状态超时。', 'Reading account status timed out.'],
    dingtalk_refresh_failed: [
      '授权尚未更新，请使用原账号和组织重新授权。',
      'Refresh authorization with the original account and organization.',
    ],
    dingtalk_logout_failed: [
      '解除授权失败，请检查账号状态。',
      'Could not revoke authorization. Check the account status.',
    ],
    dingtalk_install_failed: [
      '未能安装连接组件，请重试。',
      'Could not install the connection components.',
    ],
    dingtalk_status_failed: ['无法读取钉钉账号状态。', 'Could not read DingTalk account status.'],
    dingtalk_login_failed: ['钉钉授权未完成。', 'DingTalk authorization did not complete.'],
  };
  let installing = false;
  async function request(action, profile, attemptId) {
    context.signal.throwIfAborted();
    const result = await context.client.request('POST', '/accounts', {
      action,
      ...(profile && { profile }),
      ...(attemptId && { attemptId }),
    });
    if (result.error) throw new Error(result.error);
    return result;
  }
  async function accountAction(action, profile) {
    const method =
      { addAccount: 'add', refreshAccount: 'status', reauthorize: 'refresh', signOut: 'logout' }[
        action
      ] || action;
    const attemptId = method === 'status' ? undefined : crypto.randomUUID();
    async function perform() {
      let result = await request(method, method === 'status' ? undefined : profile, attemptId);
      while (result.pending) {
        progress = result.progress;
        render();
        await new Promise((done) => setTimeout(done, 750));
        result = await request('poll', undefined, result.pending);
      }
      return result;
    }
    let result = await perform();
    if (
      !result.cliName &&
      !result.cancelled &&
      ['connect', 'add'].includes(method) &&
      context.nativeAction
    ) {
      installing = true;
      try {
        if (!(await context.nativeAction('install', { attemptId }))) return await request('status');
      } finally {
        installing = false;
      }
      result = await perform();
    }
    if (result.cancelled) return { ...(await request('status')), cancelled: true };
    if (!result.cliName && method !== 'status') throw new Error('dingtalk_install_failed');
    if (method !== 'status' && result.authenticated) await context.setConnectionActive(true);
    else if (method === 'logout') await context.setConnectionActive(false);
    return result;
  }
  async function run(action, profile) {
    if (busy) return;
    backgroundRead = undefined;
    busy = true;
    const previousExpiry = status?.accounts?.find(
      (account) => account.id === profile,
    )?.authorizationExpiresAt;
    problem = undefined;
    confirming = undefined;
    if (action === 'refreshAccount') progress = { phase: 'refreshing' };
    render();
    try {
      status = await accountAction(action, profile);
      retry = undefined;
      if (action === 'refreshAccount' && !status.cancelled) {
        const account = status.accounts.find((item) => item.id === profile);
        const expiry = account?.authorizationExpiresAt;
        let message;
        if (!account)
          message = text('此账号已不在连接列表中。', 'This account is no longer connected.');
        else if (account.authorizationExpired)
          message = text('此账号的授权已过期。', 'Authorization has expired for this account.');
        else if (!expiry)
          message = text('钉钉未提供到期时间。', 'DingTalk did not provide an expiry date.');
        else if (expiry === previousExpiry)
          message = text(
            '授权仍然有效，到期时间未变。',
            'Authorization is still valid. The expiry date is unchanged.',
          );
        else
          message = text('授权有效期已更新。', 'The authorization expiry date has been updated.');
        context.showFeedback?.(element, message, 'default');
      }
    } catch (e) {
      const message = String(e.message ?? e);
      problem = failures[message]
        ? text(...failures[message])
        : text(
            '暂时无法完成账号操作，请重试。',
            'The account action could not be completed. Try again.',
          );
      context.showFeedback?.(element, problem, 'danger');
      retry = () => run('status');
      if (action !== 'status') {
        try {
          status = await request('status');
          if (action !== 'signOut' && !(action === 'connect' && status.authenticated))
            retry = () => run(action, profile);
        } catch {
          status = undefined;
        }
      }
    } finally {
      busy = false;
      progress = undefined;
      render();
    }
  }
  const phases = {
    checkingCLI: ['正在准备连接', 'Preparing your connection'],
    downloading: ['正在下载连接组件', 'Downloading connection components'],
    installing: ['正在安装连接组件', 'Installing connection components'],
    refreshing: ['正在刷新授权状态', 'Refreshing authorization status'],
    checkingLogin: ['检查登录状态', 'Checking login'],
    signingOut: ['正在退出', 'Signing out'],
    authorizing: ['请在浏览器中完成授权', 'Authorize in your browser'],
    verifyingLogin: ['正在验证登录', 'Verifying login'],
  };
  function render() {
    if (context.signal.aborted) return;
    clearTimeout(timer);
    element.replaceChildren();
    if (progress) {
      const [zh, en] = phases[progress.phase] ?? phases.checkingCLI;
      const panel = document.createElement('div');
      panel.className = 'channel-native-progress';
      const label = paragraph(text(zh, en));
      label.setAttribute('role', 'status');
      const indicator = document.createElement('span');
      indicator.className = 'hh-spinner';
      indicator.setAttribute('aria-hidden', 'true');
      panel.append(indicator, label);
      if (progress.percent != null) {
        const bar = document.createElement('progress');
        bar.max = 100;
        bar.value = progress.percent;
        bar.setAttribute('aria-label', text(zh, en));
        panel.append(bar);
      }
      if (progress.cancelId)
        panel.append(
          button(text('取消连接', 'Cancel connection'), () =>
            (installing
              ? context.nativeAction('cancelInstall', { attemptId: progress.cancelId })
              : request('cancel', undefined, progress.cancelId)
            ).catch(() => {
              problem = text(
                '未能取消连接，请重试。',
                'Could not cancel the connection. Try again.',
              );
              context.showFeedback?.(element, problem, 'danger');
              render();
            }),
          ),
        );
      if (problem && !context.showFeedback) panel.append(paragraph(problem));
      element.append(panel);
      return;
    }
    if (problem) {
      if (!context.showFeedback) {
        const p = paragraph(problem);
        p.setAttribute('role', 'alert');
        element.append(p);
      }
      if (retry && !busy) element.append(button(text('重试', 'Retry'), retry));
      if (!status?.accounts?.length) return;
    }
    if (busy) {
      element.append(
        paragraph(
          status
            ? text('处理中…', 'Working…')
            : text('正在读取钉钉账号…', 'Loading DingTalk accounts…'),
        ),
      );
      return;
    }
    const accounts = status?.accounts ?? [];
    const now = Date.now();
    if (accounts.length) {
      const title = document.createElement('h3');
      title.textContent = text('已保存的账号', 'Saved accounts');
      element.append(title);
    }
    for (const account of accounts) {
      const row = document.createElement('div');
      row.className = 'channel-account channel-account-profile';
      const name = document.createElement('span');
      name.textContent = [
        account.accountName || account.userId,
        account.organizationName || text('组织名称未知', 'Unknown organization'),
      ].join(' · ');
      row.append(name);
      const actions = document.createElement('div');
      actions.className = 'detail-actions';
      if (confirming === account.id)
        actions.append(
          button(
            text('取消', 'Cancel'),
            () => {
              confirming = undefined;
              render();
            },
            'channel-disconnect',
          ),
          button(
            text('确认退出', 'Confirm sign-out'),
            () => run('signOut', account.id),
            'channel-disconnect',
          ),
        );
      else
        actions.append(
          button(
            text('解除授权', 'Revoke authorization'),
            () => {
              confirming = account.id;
              render();
            },
            'channel-disconnect',
          ),
        );
      const expiry = document.createElement('small');
      expiry.className = 'channel-account-expiry';
      const expired = account.authorizationExpired || account.authorizationExpiresAt <= now;
      const expiryLabel = expired
        ? text('授权已过期', 'Authorization expired')
        : account.authorizationExpiresAt
          ? text('授权有效期至', 'Authorized until')
          : text('授权到期时间未知', 'Authorization expiry unavailable');
      expiry.append(
        expiryLabel +
          (account.authorizationExpiresAt
            ? ' ' + new Date(account.authorizationExpiresAt).toLocaleString(context.locale)
            : ''),
      );
      if (!expired) expiry.append(refreshAuthorizationButton(account.id));
      expiry.append(button(text('重新授权', 'Reauthorize'), () => run('reauthorize', account.id)));
      row.append(actions, expiry);
      element.append(row);
    }
    const nextExpiry = Math.min(
      ...accounts
        .map((account) => account.authorizationExpiresAt)
        .filter((expiresAt) => expiresAt > now),
    );
    if (Number.isFinite(nextExpiry))
      timer = setTimeout(render, Math.min(2147483647, nextExpiry - now));
    if (status)
      element.append(
        button(
          accounts.length ? text('添加账号', 'Add account') : text('连接钉钉', 'Connect DingTalk'),
          () => run(accounts.length ? 'addAccount' : 'connect'),
        ),
      );
  }
  const stop = context.onNativeProgress?.((next) => {
    progress = next;
    render();
  });
  async function refresh() {
    if (busy || backgroundRead || context.signal.aborted) return;
    if (!status) return run('status');
    const read = request('status');
    backgroundRead = read;
    try {
      const next = await read;
      if (backgroundRead !== read || context.signal.aborted || next.pending) return;
      const changed = JSON.stringify(next.accounts) !== JSON.stringify(status.accounts);
      status = next;
      if (changed) render();
    } catch {
      if (backgroundRead === read && !context.signal.aborted)
        context.showFeedback?.(element, text(...failures.dingtalk_status_failed), 'danger');
    } finally {
      if (backgroundRead === read) backgroundRead = undefined;
    }
  }
  window.addEventListener('focus', refresh, { signal: context.signal });
  void run('status');
  return {
    unmount() {
      clearTimeout(timer);
      stop?.();
    },
  };
}
