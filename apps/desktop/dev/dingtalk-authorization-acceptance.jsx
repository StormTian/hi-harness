import { act } from 'react';
import { createRoot } from 'react-dom/client';
import dingtalkPackage from '../../../plugins/channels/dingtalk/package.json';
import { rememberIdentity } from '../src/renderer/host/account-client.js';
import { initializeLanguage } from '../src/renderer/i18n/locale.js';
import {
  ConnectionsPanel,
  useChannelAuthorization,
} from '../src/renderer/pages/connections/connections.js';

const session = {
  account: { tenantId: 'local', accountId: 'fixture' },
  agent: { agentId: 'default' },
};
const { entries, ...definition } = dingtalkPackage.hhPlugin.ui;
const plugins = [
  {
    pluginId: 'dingtalk-settings',
    version: '0.0.1',
    activationId: 'fixture',
    definition: { ...definition, entry: entries.desktop },
  },
];
const connector = {
  connectionId: 'dingtalk',
  pluginId: 'dingtalk',
  account: 'Demo User',
  presentation: {
    name: 'DingTalk',
    description: 'DingTalk messages and events',
    summary: '',
    logo: '',
    sources: [],
    abilities: [],
    permissions: [],
  },
};
const account = {
  id: 'demo:demo-user',
  accountName: 'Demo User',
  organizationName: 'Demo Organization',
  authorizationExpired: false,
  authorizationExpiresAt: Date.now() + 60_000,
};

function Harness({ cache }) {
  return (
    <ConnectionsPanel
      cache={cache}
      authorization={useChannelAuthorization()}
      connectorCli={{ needsAttention: false }}
      session={session}
      plugins={plugins}
      navigate={() => {}}
    />
  );
}

async function waitFor(get, description) {
  for (let attempt = 0; attempt < 120; attempt++) {
    const value = get();
    if (value) return value;
    await act(() => new Promise((resolve) => setTimeout(resolve, 50)));
  }
  throw new Error('Missing ' + description);
}

window.IS_REACT_ACT_ENVIRONMENT = true;
rememberIdentity({ session, revision: 'fixture' });
const root = createRoot(document.querySelector('#root'));
const warning = {
  'zh-CN': '此连接需要重新授权。账号有效期来自本地记录',
  en: 'This connection needs to be reauthorized. Account expiry dates reflect locally saved records',
};
const findButton = (element, text) =>
  [...element.querySelectorAll('button')].find((button) => button.textContent === text);
try {
  for (const language of ['zh-CN', 'en']) {
    localStorage.setItem('hh.desktop.language', language);
    initializeLanguage();
    for (const state of ['reauthorization_required', 'disconnected']) {
      let connectionState = state;
      let attempt;
      let refreshed = false;
      let reconnects = 0;
      const profileRequests = [];
      const status = { accounts: [account], authenticated: true, cliName: 'dws-fixture' };
      window.fetch = async (path, options) => {
        if (path === '/hh-api/v1/connections/catalog')
          return Response.json([{ ...connector, state: connectionState }]);
        if (path === '/hh-api/v1/plugins/dingtalk-settings/http/accounts') {
          const body = JSON.parse(options.body);
          if (body.action === 'status') return Response.json(status);
          if (body.action === 'refresh' && body.attemptId) {
            profileRequests.push(body.profile);
            attempt = { id: body.attemptId, cancelled: false };
            return Response.json({
              pending: attempt.id,
              progress: { phase: 'authorizing', cancelId: attempt.id },
            });
          }
          if (body.attemptId === attempt?.id && body.action === 'cancel') {
            attempt.cancelled = true;
            return Response.json({ ok: true });
          }
          if (body.attemptId === attempt?.id && body.action === 'poll') {
            refreshed = !attempt.cancelled;
            return Response.json({ ...status, cancelled: attempt.cancelled });
          }
        }
        if (path === '/hh-api/v1/connections/dingtalk/start' && options.method === 'POST') {
          reconnects++;
          if (!refreshed) return Response.json({ error: 'unauthorized' }, { status: 401 });
          connectionState = 'connected';
          return Response.json({ status: 'connected' });
        }
        return Response.json({ error: 'not_found' }, { status: 404 });
      };
      const cache = {};
      await act(async () => root.render(<Harness key={language + state} cache={cache} />));
      const row = await waitFor(
        () =>
          [...document.querySelectorAll('.settings-list-row')].find((row) =>
            row.textContent.includes('Demo User'),
          ),
        'DingTalk connection row',
      );
      await act(async () => row.click());
      const expiry = await waitFor(
        () => document.querySelector('dialog[open] .channel-account-expiry'),
        'DingTalk account expiry',
      );
      if (!expiry.textContent.includes(language === 'en' ? 'Authorized until' : '授权有效期至'))
        throw new Error('The account expiry should remain visible');
      const detail = expiry.closest('dialog');
      const accountsTitle = language === 'en' ? 'Saved accounts' : '已保存的账号';
      if (detail.querySelector('.plugin-mount h3')?.textContent !== accountsTitle)
        throw new Error('The saved account list should not imply an active connection');
      if (detail.textContent.includes(warning[language]) !== (state === 'reauthorization_required'))
        throw new Error(
          `Unexpected connector reauthorization guidance for ${language} / ${state}: ${detail.textContent}`,
        );
      if (state !== 'reauthorization_required') continue;

      const reauthorize = language === 'en' ? 'Reauthorize' : '重新授权';
      const cancel = language === 'en' ? 'Cancel connection' : '取消连接';
      const connected = language === 'en' ? 'Connected' : '已连接';
      const authorizeButton = findButton(detail, reauthorize);
      if (!authorizeButton)
        throw new Error('A saved account must support reauthorization before expiry');
      await act(async () => authorizeButton.click());
      const cancelButton = await waitFor(
        () => findButton(detail, cancel),
        'authorization cancellation',
      );
      await act(async () => cancelButton.click());
      const retryButton = await waitFor(
        () => findButton(detail, reauthorize),
        'retry after cancellation',
      );
      if (!detail.textContent.includes(warning[language]) || reconnects)
        throw new Error('Cancellation must leave the connection waiting for reauthorization');

      await act(async () => retryButton.click());
      await waitFor(
        () => row.querySelector('.settings-list-status')?.textContent === connected,
        'connected status after reauthorization',
      );
      if (profileRequests.length !== 2 || profileRequests.some((profile) => profile !== account.id))
        throw new Error('Reauthorization must use the selected account');
      if (reconnects !== 1 || document.body.textContent.includes(warning[language]))
        throw new Error(
          'Successful reauthorization must restore the connection and clear the warning',
        );
    }
  }
  document.documentElement.dataset.verification = 'passed';
} finally {
  await act(async () => root.unmount());
}
