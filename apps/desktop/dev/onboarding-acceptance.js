import imageEntry from '../../../plugins/models/openai-images/dist/ui/index.js?url&no-inline';
import imagePackage from '../../../plugins/models/openai-images/package.json';
import catalog from 'virtual:hh-onboarding-plugin-catalog';
// Development-only: real onboarding components, synthetic account/bridge, no model or personal data.
import React, { useState, StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { InstalledSetupView } from '../src/renderer/pages/onboarding/installed-setup';
import { OnboardingGate, OnboardingCard } from '../src/renderer/pages/onboarding/onboarding';
import { onboardingKey, readOnboarding } from '../src/renderer/pages/onboarding/onboarding-state';
import { rememberIdentity } from '../src/renderer/host/account-client';
import { PetProvider } from '../src/renderer/pages/pets/pet-avatar';
import { client } from '../src/renderer/host/chat-client';
import { hhColors } from '@hi-harness/design-tokens';
import '../src/renderer/app/styles.css';
import '../src/renderer/pages/pets/pets.css';
const h = React.createElement;
for (const [name, value] of Object.entries(hhColors))
  document.documentElement.style.setProperty('--' + name, value);
const query = new URLSearchParams(location.search);
const mode = query.get('case') ?? 'ready';
const secondKind = 'pi';
const session = {
  account: { tenantId: 'fixture', accountId: mode, providerId: 'fixture', displayName: '验收账号' },
  agent: { agentId: 'fixture-pa', name: 'hi bot' },
};
const decisionProviders = catalog.plugins
  .filter((p) => p.manifest.kind === 'decision' && p.desktopDecision)
  .map((p) => ({ providerId: p.manifest.id, ...p.desktopDecision }));
const key = onboardingKey(session);
const status = { session, revision: 'fixture' };
const settings = {
  version: 1,
  codexPath: '/fixture/codex',
  isolatedCodexHome: true,
  decision: {
    enabled: false,
    provider: 'openai',
    endpoint: '',
    model: '',
    tokenEnv: 'HH_DECISION_TOKEN',
  },
};
let loggedIn = false,
  healthy = !['none', 'login-required'].includes(mode),
  selected = 'codex',
  selectedModel = null,
  changes = 0,
  sends = 0,
  connected = false,
  goal = false,
  refresh;
let profiles =
  mode === 'none'
    ? []
    : [
        { profileId: 'codex', kind: 'codex', availability: 'ready' },
        { profileId: secondKind, kind: secondKind, availability: 'ready' },
      ];
window.webkit = {
  messageHandlers: {
    hh: {
      postMessage: async ({ method, action, kind, input }) => {
        if (method === 'account' && action === 'updateProfile')
          return { ...session, account: { ...session.account, ...input } };
        if (method === 'installedSetup') {
          if (action === 'firstRunSettings')
            return { settings, defaults: settings.decision, decisionProviders };
          if (action === 'inspect')
            return {
              accountStatus: { ...status, session: loggedIn ? session : null },
              providers: { items: [{ id: 'fixture', label: '使用演示账号登录' }] },
              settings,
              defaults: settings.decision,
              decisionProviders,
              codex: { state: 'ready', reused: true, detail: '合成环境，无真实登录' },
            };
          if (action === 'loginOptions')
            return {
              accountStatus: { ...status, session: null },
              providers: { items: [{ id: 'fixture', label: '使用演示账号登录' }] },
            };
          if (action === 'signIn') {
            loggedIn = true;
            return status;
          }
          if (action === 'save') {
            setTimeout(() => {
              rememberIdentity(status);
              refresh();
            }, 0);
            return { ok: true };
          }
        }
        if (method === 'detectHarnesses') return { openclaw: false, opencode: false };
        if (method === 'codexCliStatus') return { loginStatus: healthy ? 'chatgpt' : 'signedOut' };
        if (method === 'onboardingCodexStatus') {
          if (mode === 'health-failure') throw Error('fixture-health-failure');
          return {
            state: healthy ? 'ready' : mode === 'none' ? 'missing' : 'login',
            loginStatus: healthy ? 'chatgpt' : 'signedOut',
          };
        }
        if (method === 'checkCodexReady') {
          if (mode === 'health-failure') throw Error('fixture-health-failure');
          return healthy;
        }
        if (method === 'petState') return { catalog: { items: [] }, currentPetId: null };
        if (method === 'openModelSettings') {
          healthy = true;
          profiles = [{ profileId: 'codex', kind: 'codex', availability: 'ready' }];
          window.dispatchEvent(new Event('focus'));
          return null;
        }
        if (method === 'connectHarness') {
          profiles.push({ profileId: kind, kind, availability: 'ready' });
          return { profileId: kind };
        }
        return null;
      },
    },
  },
};
const imagePlugin = {
  pluginId: 'openai-images',
  version: imagePackage.version,
  activationId: 'fixture-images',
  definition: { ...imagePackage.hhPlugin.ui, entry: 'index.js' },
};
const importMap = document.createElement('script');
importMap.type = 'importmap';
importMap.textContent = JSON.stringify({
  imports: {
    ['hh://app/hh-plugins/fixture/openai-images/' +
    imagePackage.version +
    '/fixture-images/index.js']: new URL(imageEntry, location.href).href,
  },
});
document.head.append(importMap);
client.pluginUi = async () => ({ revision: 'fixture', items: [imagePlugin], ideas: [] });
let imageSettings = null;
client.pluginRequest = async (plugin, method, path, body) => {
  if (plugin !== imagePlugin.pluginId) throw Error('fixture-plugin');
  if (path === '/models') return ['demo-image'];
  if (path === '/settings' && method === 'GET') return imageSettings;
  if (path === '/settings' && method === 'POST') {
    const { apiKey, expectedRevision, ...rest } = body;
    return (imageSettings = {
      ...rest,
      hasApiKey: apiKey !== null,
      verified: true,
      revision: (expectedRevision ?? 0) + 1,
    });
  }
  throw Error('fixture-route');
};
const customModels = [];
client.modelConfigurations = async () => customModels;
client.discoverGptModels = async () => ['demo-chat'];
client.saveModelConfiguration = async ({ apiKey, ...row }) => {
  const item = { ...row, revision: 1, hasApiKey: Boolean(apiKey) };
  customModels.push(item);
  return item;
};

client.channelApplications = async () => ({ items: [], nextCursor: null });
client.mainConversation = async () => ({
  conversationId: 'fixture',
  runtimeProfileId: selected,
  runtimeModel: selectedModel,
});
client.models = async () => [
  ...customModels.map((m) => ({
    id: m.model,
    name: m.name,
    configurationId: m.id,
    available: true,
  })),
  {
    provider: 'fixture',
    id: 'demo',
    name: '演示模型',
    vendor: '演示供应商',
    source: 'native',
    available: true,
    isDefault: true,
  },
  {
    provider: 'fixture',
    id: 'demo-fast',
    name: '快速演示模型',
    vendor: '演示供应商',
    source: 'native',
    available: true,
  },
];
let decisionSettings = {
  ...settings.decision,
  provider: 'openai-decisions',
  endpoint: 'https://api.openai.com/v1/decisions',
  model: 'gpt-6-luna',
  revision: null,
  inherited: true,
  hasApiKey: false,
};
client.decisionSettings = async () => decisionSettings;
client.decisionProviders = async () => decisionProviders;
client.testDecisionSettings = async () => ({ ok: true });
client.saveDecisionSettings = async ({ apiKey, expectedRevision, ...draft }) =>
  (decisionSettings = {
    ...draft,
    hasApiKey: Boolean(apiKey) || decisionSettings.hasApiKey,
    revision: (expectedRevision ?? 0) + 1,
    inherited: false,
  });
client.profiles = async (kind) => {
  if (mode === 'load-failure') throw Error('fixture');
  return kind ? profiles.filter((p) => p.kind === kind) : profiles;
};
client.main = async (id) => {
  if (mode === 'save-failure') throw Error('fixture');
  return { conversationId: 'fixture', profileId: selected, kind: selected };
};
client.selectRuntime = async (_id, { profileId, model }) => {
  changes++;
  if (mode === 'save-failure') throw Error('fixture');
  selected = profileId;
  selectedModel = model ?? null;
  return { conversationId: 'fixture', profileId, kind: profileId, model: selectedModel };
};
client.connections = async () =>
  connected
    ? [{ pluginId: 'example', state: 'connected', presentation: { name: 'Example Mail' } }]
    : [];
client.send = async () => {
  sends++;
  throw Error('fixture-must-not-send');
};
function MainPreview({ page, setPage, draft, setDraft, refresh }) {
  const stage = readOnboarding(localStorage, key);
  return h(
    'main',
    { style: { maxWidth: 760, margin: '90px auto', padding: 20 } },
    h('h1', null, '主聊'),
    page === 'chat'
      ? h(
          React.Fragment,
          null,
          stage === 'guide' &&
            h(OnboardingCard, {
              session,
              active: true,
              hasGoal: goal,
              onNavigate: setPage,
              onCompose: setDraft,
              onGoal: () => setPage(goal ? 'goals' : 'ideas'),
              onDismiss: () => {
                localStorage.setItem(key, 'dismissed');
                refresh();
              },
            }),
          h('textarea', {
            'aria-label': '消息草稿',
            value: draft,
            onChange: (e) => setDraft(e.target.value),
            style: { width: '100%', minHeight: 100 },
          }),
        )
      : h(
          React.Fragment,
          null,
          h('h2', null, page === 'connections' ? '连接器' : '目标入口'),
          h('p', null, '这里只模拟业务回执，打开入口不改变完成状态。'),
          h(
            'button',
            {
              className: 'pill',
              onClick: () => {
                if (page === 'connections') connected = true;
                else goal = true;
                setPage('chat');
              },
            },
            '模拟业务成功并返回',
          ),
          h('button', { className: 'pill', onClick: () => setPage('chat') }, '不操作，返回主聊'),
        ),
  );
}

function Preview() {
  const [revision, setRevision] = useState(0);
  const [page, setPage] = useState('chat');
  const [draft, setDraft] = useState('');
  refresh = () => setRevision((v) => v + 1);
  const stage = readOnboarding(localStorage, key);
  const toolbar = h(
    'details',
    {
      style: {
        position: 'fixed',
        top: 12,
        right: 16,
        zIndex: 9999,
        background: 'var(--white)',
        borderRadius: 8,
        padding: '6px 10px',
        fontSize: 12,
        color: 'var(--muted)',
      },
    },
    h('summary', { style: { cursor: 'pointer' } }, '演示预览'),
    h(
      'div',
      { style: { display: 'grid', gap: 8, padding: '10px 4px' } },
      h('strong', null, '合成环境 · 不连接真实账号或模型'),
      ...['ready', 'none', 'login-required', 'health-failure', 'load-failure', 'save-failure'].map(
        (c) => h('a', { key: c, href: '/dev/onboarding-acceptance.html?case=' + c }, c),
      ),
      h(
        'button',
        {
          onClick: () => {
            localStorage.removeItem(key);
            location.reload();
          },
        },
        '重新开始',
      ),
      h(
        'output',
        null,
        `阶段 ${stage ?? '登录'} · Runtime ${selected} · 保存 ${changes} · 发消息 ${sends}`,
      ),
    ),
  );
  const guide = h(MainPreview, { page, setPage, draft, setDraft, refresh });
  return h(
    React.Fragment,
    null,
    toolbar,
    h(
      PetProvider,
      null,
      !stage
        ? h(InstalledSetupView)
        : h(
            OnboardingGate,
            { key: revision, session, onUpdated: (updated) => Object.assign(session, updated) },
            guide,
          ),
    ),
  );
}
if (readOnboarding(localStorage, key)) rememberIdentity(status);
createRoot(document.querySelector('#root')).render(h(StrictMode, null, h(Preview)));
