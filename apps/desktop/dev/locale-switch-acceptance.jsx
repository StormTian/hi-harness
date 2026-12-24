import {
  configureDshReferenceChat,
  DshReferenceChat,
  verifyDshReferences,
} from './dsh-reference-acceptance.jsx';
import { configureAntigravity, verifyAntigravity } from './antigravity-acceptance.js';
import { configureOpenCodeChat, verifyOpenCodeModelPicker } from './opencode-model-acceptance.js';
import { ScheduleRuns } from '../src/renderer/pages/schedules/schedule-runs.js';
import { useState } from 'react';
import { createRoot } from 'react-dom/client';
import { client, runtimeConnection } from '../src/renderer/host/chat-client.js';
import { saveDesktopLanguage, useDesktopLanguage } from '../src/renderer/i18n/locale.js';
import { DesktopToastLayer } from '../src/renderer/ui/result-toast.js';
import { ItemsPage } from '../src/renderer/pages/goals/items-page.js';
import { SkillsPanel } from '../src/renderer/pages/skills/skills.js';
import { HarnessSettingsPanel } from '../src/renderer/pages/harnesses/harness-settings.js';
import { OnboardingGate } from '../src/renderer/pages/onboarding/onboarding.js';
import { onboardingKey } from '../src/renderer/pages/onboarding/onboarding-state.js';

const connected = { reconnecting: false, revision: 0 };
const scanRequests = [];
runtimeConnection.getSnapshot = () => connected;

const tasks = [
  ['open', 'human', '用户写的任务'],
  ['in_progress', 'human', 'In-flight task'],
  ['awaiting_confirmation', 'agent', 'Approval task'],
  ['open', 'agent', 'Agent task'],
  ['done', 'human', 'Completed task'],
  ['closed', 'agent', 'Closed task'],
].map(([state, worker, title], index) => ({
  taskId: String(index),
  state,
  worker,
  title,
  description: '用户写的描述',
  conversationId: 'fixture',
  goalId: null,
  blockedBy: [],
  dependsOn: [],
  doneWhen: [],
  revision: 1,
}));
const confirmationId = '636e3b59-f3ae-4eeb-aec3-7d32b9917889';
tasks[2].confirmation = {
  confirmationId,
  question: '批准发布说明？',
  context: '这是用户原文。',
  recommendation: '保留现有内容。',
  nextAction: '交给原任务继续处理。',
};
const mode = new URLSearchParams(location.search).get('case');
if (mode === 'edit') {
  Object.assign(tasks[0], {
    goalId: 'goal',
    description: '**Notes**',
    dependsOn: ['missing-internal-id'],
    doneWhen: ['Check', 'Record'],
  });
  client.goal = async () => ({ title: 'Goal', state: 'active' });
  client.tasks = async () => ({ items: [tasks[0]] });
}
const taskRows = mode === 'empty' ? [] : tasks;
const taskGroups = {
  needs_me: { awaiting_confirmation: [2], open: [0], in_progress: [1] },
  human: { open: [0], in_progress: [1], done: [4] },
  agent: { awaiting_confirmation: [2], open: [3], closed: [5] },
  all: { awaiting_confirmation: [2], open: [0, 3], in_progress: [1], done: [4], closed: [5] },
};
const taskRequests = [];
const confirmationRequests = [];
let failedOperations = 0;
const cliInstalled = {
  dsh: mode === 'acp-setup' || mode === 'acp-setup-remote',
  ...((mode === 'claude-code' || mode === 'acp-member') && { 'claude-code': false }),
};
const claudeLogin = "'/service tools/claude.exe' auth login";
let claudeProfileUnavailable = false;
let releaseScan;
let failRecheck = false;
let recheckGate;
let releaseInstall;
let releaseSwitch;
const openCodeInstall = mode === 'opencode-unsupported' || mode === 'opencode-missing';
const managedOpenCodeVersion = '2.5.1';
let openCodeConnected = false;
let openCodeSelected;
let openCodeAttempts = 0;
const openCodeHttp = mode === 'opencode-http';
const openCodeSelection = mode.startsWith('opencode-acp') || openCodeHttp;
let openCodeLoginReads = 0;
let dshConfigured = false;
let dshConfigureRunning = false;
const acpSetupMode = mode === 'acp-setup' || mode === 'acp-setup-remote';
const acpLocal = mode === 'acp-setup';
const makeAcpSetup = () => ({
  kind: 'dsh',
  installed: true,
  canManage: true,
  localRuntime: acpLocal,
  host: acpLocal ? 'local-mac.local' : 'build-box.internal',
  user: acpLocal ? 'marc' : 'deploy',
  configHome: '/srv/dsh-home',
  commandHint: 'DSH_HOME=/srv/dsh-home dsh --profile web',
  providerConfigured: dshConfigured,
  modelReady: dshConfigured,
  actionPending: dshConfigureRunning,
});
const installRequests = [];
const profile = (kind, availability, profileId = kind) => ({ kind, profileId, availability });
Object.assign(client, {
  skills: async () => ({
    items: [
      {
        name: 'hh-goal',
        source: 'builtin',
        description:
          '管理目标的创建、推进、调整和汇报；持续托付、工作事件、协作请求与本人待办适用。按当前场景加载相关指南，查询和临时协作不要求创建目标。',
        enabled: true,
      },
      { name: 'hh-goal', source: 'workspace', description: '用户自定义技能说明', enabled: true },
      { name: 'imported-skill', source: 'workspace', description: '第三方技能说明', enabled: true },
    ],
  }),
  allTasks: async (cursor, limit, filter, { state }) => {
    taskRequests.push([cursor, limit, filter, state]);
    if (cursor !== undefined || limit !== 20 || !Object.hasOwn(taskGroups[filter], state))
      throw Error('Unexpected Tasks request');
    return { items: mode === 'empty' ? [] : taskGroups[filter][state].map((id) => tasks[id]) };
  },
  task: async (id) => taskRows.find((task) => task.taskId === id),
  taskProgress: async () => ({ items: [] }),
  setTaskState: async () => {
    failedOperations += 1;
    throw Error('fixture');
  },
  confirmTask: async (taskId, reply) => {
    confirmationRequests.push([taskId, reply]);
    failedOperations += 1;
    throw Error('fixture');
  },
  taskCounts: async () => ({
    items: taskRows.map(({ worker, state }) => ({ worker, state, count: 1 })),
  }),
  profiles: async (kind, view) => {
    if (screen === 'onboarding' && view === 'selection') return [profile('claude-code', 'ready')];
    if (openCodeSelection && kind === 'opencode') {
      const legacy = { ...profile(kind, 'ready', 'legacy'), capabilities: { version: '1.19.5' } };
      const acp = { ...profile(kind, 'ready', 'local-acp'), capabilities: { version: '2.4.6' } };
      if (openCodeHttp)
        return openCodeConnected ? [acp, legacy] : [{ ...acp, availability: 'unavailable' }];
      if (mode === 'opencode-acp-login') return openCodeConnected ? [acp] : [];
      return openCodeConnected ? [legacy, acp] : [{ ...legacy, availability: 'unavailable' }];
    }
    if (openCodeInstall && kind === 'opencode')
      return openCodeConnected
        ? [
            {
              ...profile(kind, 'ready', 'local-acp'),
              capabilities: { version: managedOpenCodeVersion },
            },
          ]
        : [];
    scanRequests.push('profiles/' + kind);
    if (kind === 'claude-code' && failRecheck) throw Error('fixture');
    if (kind === 'opencode' && mode === 'error') throw Error('fixture');
    if (kind === 'claude-code' && kind in cliInstalled)
      return [
        profile(kind, cliInstalled[kind] && !claudeProfileUnavailable ? 'ready' : 'unavailable'),
      ];
    if (mode === 'acp-profiles' && kind === 'dsh') {
      return [
        profile(kind, 'ready', kind + '-work'),
        profile(kind, 'ready', kind + '-personal'),
        profile(kind, 'unavailable', 'dsh-offline'),
      ];
    }
    if ((mode === 'acp' || mode === 'acp-member' || acpSetupMode) && kind === 'dsh') {
      if (mode === 'acp-member' && kind === 'dsh')
        return [profile(kind, 'ready', 'dsh-work'), profile(kind, 'unavailable', 'dsh-offline')];
      return [profile(kind, cliInstalled[kind] ? 'ready' : 'unavailable')];
    }
    if (kind === 'openclaw') return [];
    return [profile(kind, kind === 'opencode' ? 'unavailable' : 'ready')];
  },
  openCodeSetup: async () => ({
    hasCredentials: openCodeLoginReads++ > 0,
    command: 'opencode auth login --standalone',
  }),
  harnessInstallProgress: async () => [],
  harnessInstallations: async () => {
    scanRequests.push('installations');
    if (screen === 'runtime' && mode === 'claude-code' && !releaseScan)
      await new Promise((resolve) => {
        releaseScan = resolve;
      });
    return {
      canManage: mode !== 'acp-member' && mode !== 'opencode-acp',
      ...cliInstalled,
      ...(cliInstalled['claude-code'] && { claudeCodeLoginCommand: claudeLogin }),
      openclaw: false,
      ...(mode.startsWith('opencode-acp') && {
        openCodeAcpVersion: '2.4.6',
        openCodeVersion: '2.4.6',
      }),
      ...(openCodeHttp && { openCodeVersion: '1.19.5' }),
      opencode: !openCodeInstall || !!cliInstalled.opencode,
      ...(cliInstalled.opencode && { openCodeAcpVersion: managedOpenCodeVersion }),
      ...(mode === 'opencode-unsupported' &&
        !cliInstalled.opencode && {
          unsupportedOpenCode: { version: '3.0.0', managedVersion: '2.x' },
        }),
      pi: true,
      codex: true,
    };
  },
  harnessInstallation: async (kind) => {
    scanRequests.push('installation/' + kind);
    await recheckGate;
    return {
      canManage: mode !== 'acp-member',
      [kind]: cliInstalled[kind],
      ...(kind === 'claude-code' && cliInstalled[kind] && { claudeCodeLoginCommand: claudeLogin }),
    };
  },
  codexInstallation: async () => ({
    cliAvailability: 'available',
    loginStatus: 'signedOut',
    currentVersion: '1.0.0',
    recommendedVersion: null,
    helperFailures: [],
  }),
  installHarness: async (kind) => {
    installRequests.push(kind);
    if (openCodeInstall && kind === 'opencode') {
      cliInstalled.opencode = true;
      return { version: managedOpenCodeVersion };
    }
    if ((mode === 'acp' && kind === 'dsh') || (mode === 'claude-code' && kind === mode)) {
      await new Promise((resolve) => {
        releaseInstall = resolve;
      });
      if (screen === 'runtime' && installRequests.length === 1)
        throw Error('harness_install_failed');
      cliInstalled[kind] = true;
      return { version: kind === 'claude-code' ? '2.1.348' : '0.2.2-rc.5' };
    }
    failedOperations += 1;
    await new Promise((resolve) => setTimeout(resolve, 200));
    throw Error('harness_install_failed');
  },
  ...((openCodeSelection || openCodeInstall) && {
    connectHarness: async (kind) => {
      assert(kind === 'opencode', 'Unexpected runtime');
      assert(
        !openCodeInstall || cliInstalled.opencode,
        'Connected before installing a compatible CLI',
      );
      openCodeAttempts++;
      if (mode === 'opencode-acp-retry' && openCodeAttempts === 1) throw Error('Connection failed');
      openCodeConnected = true;
      return { profileId: openCodeHttp ? 'legacy' : 'local-acp' };
    },
  }),
  ...(acpSetupMode
    ? {
        harnessSetupStatus: async (kind) => makeAcpSetup(kind),
        startDshConfigure: async () => {
          dshConfigureRunning = true;
          return { status: 'started', setup: makeAcpSetup('dsh') };
        },
        cancelDshConfigure: async () => {
          dshConfigureRunning = false;
          return { status: 'cancelled', setup: makeAcpSetup('dsh') };
        },
        historySessions: async () => {
          scanRequests.push('historySessions');
          return { items: [], supportsTranscript: false };
        },
      }
    : {
        harnessSetupStatus: undefined,
        historySessions: undefined,
      }),
});

const root = document.querySelector('#root');
const screen = new URLSearchParams(location.search).get('screen') ?? 'tasks';
const onboardingSession = {
  account: { tenantId: 'fixture', accountId: 'fixture', providerId: 'fixture' },
  agent: { agentId: 'fixture', name: 'Nova' },
};
if (screen === 'onboarding') {
  localStorage.setItem(onboardingKey(onboardingSession), 'agent');
  claudeProfileUnavailable = true;
  client.connections = async () => [];
  client.channelApplications = async () => ({ applications: [] });
}
const referenceChat =
  mode === 'antigravity'
    ? configureAntigravity(screen)
    : screen === 'references' || screen === 'preview'
      ? configureDshReferenceChat(mode)
      : screen === 'opencode-chat'
        ? configureOpenCodeChat()
        : null;
if (screen === 'preview') {
  referenceChat.messages.push({
    role: 'assistant',
    id: 'report',
    text: '[Report](report.md)',
    createdAt: '2026-11-01T00:00:00Z',
  });
  client.previewMessageFile = async () => ({ kind: 'text', content: 'Report contents' });
}
const lastFiredAt = '2026-04-02T12:00:00Z';
let complete = false;
const recordedInput = `计划触发时刻：${lastFiredAt}\n\n【Goal 每日复盘】\n<default-scheduler-task>Review the week</default-scheduler-task>`;
const requestedRuns = [];
client.goalScheduleRuns = async (_id, cursor) => {
  requestedRuns.push(cursor);
  if (cursor)
    return {
      items: [
        { plannedAt: '2026-04-01T12:00:00Z', state: 'failed', failureReason: 'runtime_timeout' },
      ],
    };
  return {
    items: [
      {
        plannedAt: lastFiredAt,
        startedAt: lastFiredAt,
        input: recordedInput,
        state: complete ? 'succeeded' : 'running',
        ...(complete && { endedAt: '2026-04-02T14:05:57Z' }),
      },
    ],
    nextCursor: 'older',
  };
};

function App() {
  const [hidden, setHidden] = useState(false);
  const language = useDesktopLanguage();
  const [countSlot, setCountSlot] = useState(null);
  const [currentProfileId, setCurrentProfileId] = useState('pi');
  const [pendingProfile, setPendingProfile] = useState(null);
  return (
    <main data-language={language}>
      <DesktopToastLayer />
      <span ref={setCountSlot} />
      <button
        type="button"
        data-fixture-language
        onClick={() => void saveDesktopLanguage(language === 'en' ? 'zh-CN' : 'en')}
      >
        {language === 'en' ? '简体中文' : 'English'}
      </button>
      {screen === 'runs' ? (
        <ScheduleRuns
          schedule={{ scheduleId: 'job', timezone: 'UTC', lastFiredAt }}
          formatTime={(time) => time}
        />
      ) : referenceChat ? (
        <>
          {screen === 'preview' && (
            <button data-toggle-chat aria-pressed={hidden} onClick={() => setHidden(!hidden)}>
              Toggle chat
            </button>
          )}
          <DshReferenceChat chat={referenceChat} hidden={hidden} />
        </>
      ) : screen === 'tasks' ? (
        <ItemsPage
          agentName="Nova"
          goals={[]}
          scopeKey="fixture"
          onOpenGoal={() => {}}
          onCompose={() => {}}
          active
        />
      ) : screen === 'skills' ? (
        <SkillsPanel />
      ) : screen === 'onboarding' ? (
        <OnboardingGate session={onboardingSession} onUpdated={() => {}} />
      ) : (
        <HarnessSettingsPanel
          scope={{ tenantId: 'fixture', accountId: 'fixture', agentId: 'fixture' }}
          initiallyExpandCodex={false}
          onConfigureModel={() => {}}
          onModelsChanged={() => {}}
          modelSettingsRevision={0}
          selection={{
            currentProfileId,
            pendingProfile,
            async onSelectProfile(profile, checkReady) {
              setPendingProfile(profile);
              await new Promise((resolve) => {
                releaseSwitch = resolve;
              });
              if (await checkReady()) {
                if (profile.kind === 'opencode') openCodeSelected = profile.profileId;
                setCurrentProfileId(profile.profileId);
              }
              setPendingProfile(null);
            },
          }}
          countSlot={countSlot}
        />
      )}
    </main>
  );
}

createRoot(root).render(<App />);

const text = () => document.body.innerText;
const match = (value, expected) => {
  if (!expected.test(value)) throw Error(`Expected ${expected}; observed: ${value}`);
};
async function waitFor(find) {
  for (let tries = 0; tries < 150; tries++) {
    const value = find();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw Error('UI state did not appear: ' + text());
}
const item = (selector, value) =>
  Array.from(root.querySelectorAll(selector)).find((node) => node.textContent.includes(value));

function assert(condition, message) {
  if (!condition) throw Error(message + ': ' + text());
}

async function changeLanguage(language) {
  root.querySelector('[data-fixture-language]').click();
  await waitFor(() => root.querySelector(`[data-language=${language}]`));
}

const taskTitles = () =>
  [...root.querySelectorAll('.items-results .item-title')].map((title) => title.textContent);

async function checkTaskFilter(label, id, titles) {
  const before = taskRequests.length;
  item('.items-switch button', label).click();
  await waitFor(() =>
    taskRequests.slice(before).some(([, , filter, state]) => filter === id && state === 'open'),
  );
  await waitFor(() => taskTitles().join('|') === titles.join('|'));
}

function searchSkills(value) {
  const field = root.querySelector('.skills-search input');
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(field, value);
  field.dispatchEvent(new Event('input', { bubbles: true }));
}

const closeToast = () =>
  document.querySelector(
    'button[data-slot="toast-close-button"], button[data-slot="toast-close"], button[aria-label="Close toast"]',
  );

async function openItem(title) {
  const button = item('.item-open', title);
  if (button.getAttribute('aria-expanded') !== 'true') button.click();
  return waitFor(
    () =>
      button.getAttribute('aria-expanded') === 'true' &&
      root.querySelector('.item-detail-pane[aria-hidden="false"], dialog.item-dialog[open]'),
  );
}

async function closeItem() {
  const dialog = root.querySelector('dialog.item-dialog[open]');
  if (dialog) dialog.dispatchEvent(new Event('cancel', { cancelable: true }));
  else window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
  await waitFor(
    () => !root.querySelector('.item-open[aria-expanded="true"], dialog.item-dialog[open]'),
  );
}

async function failTask() {
  const pane = await openItem('用户写的任务');
  const button = await waitFor(() => pane.querySelector('.item-footer .primary:not([disabled])'));
  button.click();
  const confirm = await waitFor(() =>
    root.querySelector('dialog[open] .completion-actions button:last-child'),
  );
  assert(/Confirm completion|确认完成/.test(confirm.textContent), 'Missing completion prompt');
  confirm.click();
}

async function failConfirmation() {
  const pane = await openItem('批准发布说明？');
  const button = await waitFor(() =>
    pane.querySelector('.item-footer .item-actions button:last-child:not([disabled])'),
  );
  button.click();
}

async function verifyToast(fail, en, zh) {
  await fail();
  await waitFor(() => en.test(text()));
  const englishClose = await waitFor(closeToast);
  await changeLanguage('zh-CN');
  await waitFor(() => zh.test(text()));
  assert(closeToast() === englishClose, 'An active toast was replaced on locale change');
  closeToast().click();
  await waitFor(() => !zh.test(text()));
  await changeLanguage('en');
  assert(!en.test(text()), 'A dismissed Chinese toast reappeared in English');

  await fail();
  await waitFor(() => en.test(text()));
  closeToast().click();
  await waitFor(() => !en.test(text()));
  await changeLanguage('zh-CN');
  assert(!zh.test(text()), 'A dismissed English toast reappeared in Chinese');

  await fail();
  await waitFor(() => zh.test(text()));
  const oldClose = await waitFor(closeToast);
  await fail();
  await waitFor(() => zh.test(text()) && closeToast() && closeToast() !== oldClose);
  oldClose.click();
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert(zh.test(text()) && failedOperations === 4, 'The old dismissal consumed a new event');
}

const runtimeRow = (kind) => root.querySelector('.rt-row[data-runtime="' + kind + '"]');
const detail = () => root.querySelector('.runtime-inspector');
const action = () => detail()?.querySelector('.channel-connect');
const mainSelector = () => root.querySelector('.runtime-toolbar .ui-select');
const refresh = () => root.querySelector('.rt-refresh');
const status = () => detail()?.querySelector('.rt-identity .settings-list-status');

async function openRuntime(kind) {
  if (!runtimeRow(kind)) {
    (await waitFor(() => root.querySelector('.rt-library[aria-expanded=false]'))).click();
  }
  (await waitFor(() => runtimeRow(kind)?.querySelector('.settings-list-row'))).click();
  await waitFor(() => detail()?.dataset.kind === kind);
}

async function finishSwitch() {
  const release = await waitFor(() => releaseSwitch);
  releaseSwitch = undefined;
  release();
}

async function selectMain(name) {
  root.querySelector('.rt-return').click();
  const trigger = await waitFor(() => mainSelector());
  assert(trigger.textContent.includes('Pi'), 'Changed main runtime without selection');
  const enter = (element) =>
    element.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }),
    );
  enter(trigger);
  const option = await waitFor(() =>
    Array.from(document.querySelectorAll('[role=option]')).find((node) =>
      node.textContent.includes(name),
    ),
  );
  enter(option);
  await finishSwitch();
  await waitFor(() => mainSelector()?.textContent.includes(name));
  assert(runtimeRow('pi')?.dataset.ready === 'true', 'Previous runtime is no longer available');
}

async function verifyOpenCode() {
  const unsupported = mode === 'opencode-unsupported';
  assert(!runtimeRow('opencode')?.textContent.includes('2.4.6'), 'Version belongs in details');
  await openRuntime('opencode');
  if (openCodeInstall) {
    await waitFor(() => action()?.textContent === (unsupported ? '安装 2.x' : '安装'));
    match(
      detail().textContent,
      unsupported ? /已检测到 OpenCode 3.0.0.*当前不支持此版本/ : /连接服务主机上的 OpenCode/,
    );
    await changeLanguage('en');
    await waitFor(() => action()?.textContent === (unsupported ? 'Install 2.x' : 'Install'));
    match(
      detail().textContent,
      unsupported ? /Detected OpenCode 3.0.0/ : /Connect to OpenCode on the service host/,
    );
    assert(!action().disabled && !installRequests.length, 'Missing explicit install action');
    const inspector = detail();
    action().click();
    await waitFor(() => action()?.textContent === 'Connect' && openCodeLoginReads > 0);
    assert(
      detail() === inspector &&
        !detail().textContent.includes('3.0.0') &&
        detail().textContent.includes(managedOpenCodeVersion) &&
        installRequests.join() === 'opencode',
      'Stale details after installing',
    );
    await changeLanguage('zh-CN');
    await waitFor(() => action()?.textContent === '连接');
  } else {
    await waitFor(() => action()?.textContent === '连接');
    assert(
      detail().textContent.includes(openCodeHttp ? '1.19.5' : '2.4.6'),
      'Missing detected version',
    );
    if (mode === 'opencode-acp-login') {
      await waitFor(() => item('.runtime-inspector [role="status"]', '未登录'));
      assert(text().includes('此配置尚未保存提供方凭据'), 'Missing credential guidance');
      assert(text().includes('opencode auth login --standalone'), 'Missing host login command');
    } else if (mode === 'opencode-acp' || openCodeHttp)
      assert(openCodeLoginReads === 0, 'Unexpected login request');
    await changeLanguage('en');
    if (mode === 'opencode-acp-login') {
      const loginStatus = (label) => item('.runtime-inspector [role="status"]', label);
      await waitFor(() => loginStatus('Signed out'));
      (await waitFor(() => item('.runtime-inspector button', 'Refresh sign-in status'))).click();
      await waitFor(() => loginStatus('Signed in'));
      assert(text().includes('Provider credentials are saved.'), 'Missing saved credential detail');
      await changeLanguage('zh-CN');
      await waitFor(() => loginStatus('已登录'));
      await changeLanguage('en');
      await waitFor(() => loginStatus('Signed in'));
    }
  }
  assert(
    !openCodeAttempts && !releaseSwitch,
    'Opening settings or installing started a connection',
  );
  action().click();
  if (mode === 'opencode-acp-retry') {
    await waitFor(() => text().includes('Could not connect to OpenCode.'));
    assert(!releaseSwitch && !openCodeSelected, 'Failure changed the selected runtime');
    (await waitFor(() => detail()?.querySelector('.channel-connect:not(:disabled)'))).click();
  }
  await waitFor(() => openCodeConnected && status()?.classList.contains('ready'));
  assert(
    !action() && !releaseSwitch && !openCodeSelected,
    'Connection selected a profile or still offers Connect',
  );
  const selected = openCodeHttp ? 'legacy' : 'local-acp';
  if (openCodeInstall || mode === 'opencode-acp-login') {
    await selectMain('OpenCode');
  } else {
    await waitFor(
      () => item('.runtime-inspector li', '1.19.5') && item('.runtime-inspector li', '2.4.6'),
    );
    const row = () => item('.runtime-inspector li', selected);
    row().querySelector('button').click();
    await finishSwitch();
    await waitFor(() => row()?.textContent.includes('Current runtime'));
  }
  assert(openCodeSelected === selected, 'Selected a stale profile');
  assert(
    openCodeAttempts === (mode === 'opencode-acp-retry' ? 2 : 1) &&
      installRequests.length === Number(openCodeInstall),
    'Duplicate connection or install',
  );
}

async function verifyRuntime() {
  assert(!installRequests.length, 'Detection triggered an installation');
  if (openCodeSelection || openCodeInstall) return verifyOpenCode();
  if (acpSetupMode) return verifyDshSetup();
  if (mode === 'acp-profiles' || mode === 'acp-member') return verifyDshProfiles();
  if (mode === 'error') return verifyInstallError();
  return verifyInstallRetry();
}

async function verifyDshSetup() {
  await openRuntime('dsh');
  await waitFor(() => detail()?.textContent.includes('/srv/dsh-home'));
  const assertNoHistory = (heading) => {
    assert(!detail().textContent.includes(heading), 'DSH settings displayed session history');
    assert(!scanRequests.includes('historySessions'), 'DSH settings requested session history');
  };
  assertNoHistory('已有会话');
  if (mode === 'acp-setup-remote') {
    assert(
      detail().textContent.includes('build-box.internal') &&
        detail().textContent.includes('deploy') &&
        !item('.runtime-inspector button', '配置 DeepSeek'),
      'Remote DSH details did not show remote host/user guidance',
    );
    await changeLanguage('en');
    await waitFor(() => detail().textContent.includes('build-box.internal'));
    assert(
      !item('.runtime-inspector button', 'Configure DeepSeek'),
      'Remote DSH details offered local configure button',
    );
    dshConfigured = true;
    refresh().click();
    await waitFor(
      () =>
        detail().textContent.includes('Models ready') &&
        detail().textContent.includes('Provider configured'),
    );
    assertNoHistory('Existing sessions');
    root.querySelector('.rt-return').click();
    await waitFor(() => !detail());
    return;
  }

  assert(
    detail().textContent.includes('尚未配置模型提供方') &&
      detail().textContent.includes('暂无可用模型'),
    'Missing clean DSH setup states',
  );
  item('.runtime-inspector button', '配置 DeepSeek').click();
  await waitFor(() => detail().textContent.includes('已针对 /srv/dsh-home 启动 DeepSeek 配置界面'));
  dshConfigured = true;
  const before = scanRequests.length;
  let releaseRecheck;
  recheckGate = new Promise((resolve) => {
    releaseRecheck = resolve;
  });
  window.dispatchEvent(new Event('focus'));
  await waitFor(() => scanRequests.length > before);
  assert(
    scanRequests.slice(before).join() === 'installation/dsh',
    'Queried profiles before CLI discovery finished',
  );
  releaseRecheck();
  await waitFor(() => scanRequests.length >= before + 2);
  assert(
    scanRequests.slice(before).join() === 'installation/dsh,profiles/dsh',
    'Rechecked unrelated runtimes',
  );
  await waitFor(
    () =>
      detail().textContent.includes('模型提供方已配置') &&
      detail().textContent.includes('模型已就绪'),
  );
  await changeLanguage('en');
  await waitFor(() => detail().textContent.includes('Models ready'));
  assertNoHistory('Existing sessions');
  root.querySelector('.rt-return').click();
  await waitFor(() => !detail());
}

async function verifyDshProfiles() {
  if (mode === 'acp-member') {
    await openRuntime('claude-code');
    assert(
      !action() && detail().textContent.includes('管理员安装'),
      'Unexpected member install action',
    );
    root.querySelector('.rt-return').click();
    await waitFor(mainSelector);
  }
  await openRuntime('dsh');
  const profileRow = (suffix) => item('.runtime-inspector li', 'dsh-' + suffix);
  await waitFor(() => profileRow('offline'));
  assert(!profileRow('offline').querySelector('button'), 'Unavailable profile was selectable');
  if (mode === 'acp-member') {
    assert(
      detail().querySelectorAll('.runtime-profile-action').length === 1 &&
        profileRow('work').querySelector('button'),
      'Expected only the ready profile to be selectable',
    );
    await selectMain('DeepSeek Harness');
    return;
  }
  for (const [choose, current] of [
    ['设为主聊', '当前 Runtime'],
    ['Set as main', 'Current runtime'],
  ]) {
    if (choose === 'Set as main') await changeLanguage('en');
    for (const suffix of ['personal', 'work']) {
      const button = profileRow(suffix)?.querySelector('button:not([disabled])');
      assert(button?.textContent === choose, 'Missing action for dsh-' + suffix);
      button.click();
      await finishSwitch();
      await waitFor(() => profileRow(suffix)?.textContent.includes(current));
    }
  }
}

async function verifyInstallError() {
  await changeLanguage('en');
  match(text(), /Main Chat runtime/);
  assert(mainSelector()?.textContent.includes('Pi'), 'Missing current runtime');
  await openRuntime('opencode');
  await waitFor(() => status()?.textContent === 'Unknown');
  await waitFor(() => text().includes('Could not load connection status'));
  assert(!action(), 'A failed initial read offered a connection');
  root.querySelector('.rt-return').click();
  await waitFor(mainSelector);
  await openRuntime('openclaw');
  match(detail().textContent, /OpenClaw gateway/);
  if (/\p{Script=Han}/u.test(text().replace('简体中文', ''))) throw Error(text());
  action().click();
  const failure = await waitFor(() => detail()?.querySelector('.rt-failed[role=alert]'));
  match(failure.textContent, /Installation did not finish/);
  match(action().textContent, /Retry/);
  await changeLanguage('zh-CN');
  match(failure.textContent, /安装未完成，请重试/);
  assert(
    failure === detail().querySelector('.rt-failed') && action().textContent === '重试',
    'Lost failure on language change',
  );
  action().click();
  await waitFor(
    () => failedOperations === 2 && detail()?.querySelector('.rt-failed') && !failure.isConnected,
  );
  assert(!releaseSwitch, 'Retry selected a broken installation');
}

async function verifyInstallRetry() {
  const claude = mode === 'claude-code';
  const kind = claude ? 'claude-code' : 'dsh';
  const name = claude ? 'Claude Code' : 'DeepSeek Harness';
  if (claude) {
    await waitFor(() => releaseScan);
    assert(
      !runtimeRow(kind)?.querySelector('.rt-go:not(:disabled)'),
      'Install was enabled during initial discovery',
    );
    releaseScan();
    await waitFor(() => root.querySelector('.rt-library'));
  }
  await openRuntime(kind);
  await waitFor(() => action()?.textContent === '安装');
  const install = async () => {
    action().click();
    const release = await waitFor(() => releaseInstall);
    releaseInstall = undefined;
    await waitFor(() => detail()?.querySelector('[role=progressbar]'));
    release();
  };
  await install();
  await changeLanguage('en');
  await waitFor(() => detail()?.querySelector('.rt-failed') && action()?.textContent === 'Retry');
  await install();
  await waitFor(() => status()?.classList.contains('ready'));
  assert(
    !detail().querySelector('.rt-failed') && installRequests.join() === kind + ',' + kind,
    'Unexpected installation state after retry',
  );
  if (claude) {
    assert(detail().textContent.includes(claudeLogin), 'Missing Claude Code sign-in command');
    await changeLanguage('zh-CN');
    await waitFor(() => detail().textContent.includes('如需登录'));
    failRecheck = true;
    refresh().click();
    await waitFor(() => text().includes('读取连接状态失败') && !refresh().disabled);
    assert(
      status().textContent === '可用' && !action() && !releaseSwitch,
      'A failed refresh replaced the previously confirmed configuration',
    );
    failRecheck = false;
    claudeProfileUnavailable = true;
    refresh().click();
    await waitFor(() => status()?.textContent === '暂不可用' && !refresh().disabled);
    assert(!action(), 'A failed profile prompted a reinstall');
    claudeProfileUnavailable = false;
    refresh().click();
    await waitFor(() => status()?.classList.contains('ready'));
  }
  await selectMain(name);
  assert(installRequests.length === 2, 'Unexpected installation requests');
}

async function verify() {
  if (screen === 'runs') {
    await waitFor(() => root.querySelector('[data-state="running"]'));
    const first = root.querySelector('details');
    first.querySelector('summary').click();
    await waitFor(() => text().includes('复盘今天的进展'));
    assert(
      !text().includes('default-scheduler-task'),
      'Raw scheduling metadata is open by default',
    );
    const input = first.querySelector('details');
    input.querySelector('summary').click();
    assert(input.querySelector('pre').textContent === recordedInput, 'Recorded input changed');
    await waitFor(() => root.querySelector('[data-state="failed"]'));
    assert(requestedRuns.length === 2 && requestedRuns[1] === 'older', 'Unexpected page requests');
    complete = true;
    await new Promise((resolve) => setTimeout(resolve, 5100));
    await waitFor(() => root.querySelector('[data-state="succeeded"]'));
    assert(
      first.open &&
        input.open &&
        root.querySelectorAll('.schedule-runs > details').length === 2 &&
        root.querySelector('[data-state="failed"]') &&
        text().includes('2小时 5分钟 57秒'),
      'Older or expanded run lost',
    );
    root.querySelector('[data-state="failed"]').closest('summary').click();
    await waitFor(() => text().includes('等待执行器响应超时'));
    await changeLanguage('en');
    assert(
      text().includes('Timed out waiting for the runtime'),
      'Run failure did not follow the language change',
    );
    assert(
      input.open && text().includes('2h 5m 57s') && text().includes('Original instructions'),
      'Run did not follow the language change',
    );
    return;
  }
  if (screen === 'preview') {
    const panel = () => root.querySelector('.artifact-preview');
    const toggle = await waitFor(() => root.querySelector('[data-toggle-chat]'));
    (await waitFor(() => item('button.markdown-file-link', 'Report'))).click();
    await waitFor(() => panel()?.textContent.includes('Report contents'));
    assert(panel().getAttribute('aria-label') === '内容预览', 'Missing Chinese preview label');
    await changeLanguage('en');
    await waitFor(() => panel()?.getAttribute('aria-label') === 'Content preview');
    toggle.click();
    await waitFor(() => toggle.getAttribute('aria-pressed') === 'true' && !panel());
    toggle.click();
    await waitFor(() => toggle.getAttribute('aria-pressed') === 'false');
    assert(!panel(), 'The previous preview reopened when Main became visible');
    return;
  }
  if (screen === 'onboarding') {
    (await waitFor(() => root.querySelector('button.gd-more'))).click();
    const row = () => root.querySelector('.gd-item[data-id="claude-code"]');
    const action = () => row()?.querySelector('.gd-action');
    const signIn = () => row()?.querySelector('.gd-tools');
    const install = await waitFor(action);
    assert(
      !row()?.querySelector('input[type="radio"]:enabled') && install.textContent === '安装',
      'Missing CLI was selectable',
    );
    await changeLanguage('en');
    assert(install.textContent === 'Install', 'Missing English install action');
    install.click();
    await waitFor(() => releaseInstall);
    releaseInstall();
    await waitFor(
      () =>
        signIn()?.textContent.includes(claudeLogin) &&
        signIn()?.textContent.includes('To sign in') &&
        action()?.textContent === 'Show less',
    );
    assert(
      !row()?.querySelector('input[type="radio"]:enabled') &&
        row()?.textContent.includes('Needs configuration'),
      'Unauthenticated Claude Code should show sign-in guidance instead of ready state',
    );
    await changeLanguage('zh-CN');
    await waitFor(
      () =>
        signIn()?.textContent.includes('如需登录') &&
        signIn()?.textContent.includes(claudeLogin) &&
        action()?.textContent === '收起',
    );
    action().click();
    await waitFor(() => !signIn() && action()?.textContent === '配置');
    action().click();
    await waitFor(() => signIn()?.textContent.includes(claudeLogin));
    const beforeRecheck = scanRequests.length;
    claudeProfileUnavailable = false;
    item('.gd-item[data-id="claude-code"] .gd-tools button', '重新检测').click();
    const ready = await waitFor(() => row()?.querySelector('input[type="radio"]:enabled'));
    assert(
      row().dataset.state === 'ready' &&
        installRequests.join() === 'claude-code' &&
        scanRequests.slice(beforeRecheck).includes('installation/claude-code'),
      'Recheck after sign-in did not transition Claude Code to ready',
    );
    ready.click();
    await changeLanguage('en');
    assert(ready.checked && row().dataset.state === 'ready', 'Lost the selected profile');
    return;
  }
  if (mode === 'antigravity') return verifyAntigravity(screen, waitFor, changeLanguage);
  if (screen === 'opencode-chat') return verifyOpenCodeModelPicker(waitFor, changeLanguage);
  if (screen === 'references') return verifyDshReferences(waitFor, changeLanguage, mode);
  await waitFor(() =>
    screen === 'tasks'
      ? item('button', mode === 'empty' ? '需我处理' : '用户写的任务')
      : screen === 'skills'
        ? text().includes('用户自定义技能说明')
        : root.querySelector('.runtime-toolbar .ui-select')?.textContent.includes('Pi'),
  );
  if (screen === 'runtime') return verifyRuntime();
  if (screen === 'tasks') {
    assert(item('button', 'Nova负责'), 'The Chinese assistant filter label is missing');
  }
  await changeLanguage('en');
  if (screen === 'tasks') {
    match(
      text(),
      /Needs my attention[\s\S]*Assigned to me[\s\S]*Assigned to Nova[\s\S]*All[\s\S]*To do/,
    );
    if (mode === 'edit') {
      const edits = [];
      client.updateTask = async (goalId, id, patch, revision) => {
        edits.push({ goalId, id, patch, revision });
        return { ...tasks[0], ...patch, doneWhen: patch.doneWhen.set, revision: revision + 1 };
      };
      const pane = await openItem('用户写的任务');
      await waitFor(() => pane.querySelector('.item-description strong'));
      assert(!pane.innerText.includes('missing-internal-id'), 'Unknown prerequisite leaked an ID');
      pane.querySelector('.sheet-actions button').click();
      await waitFor(() => pane.querySelector('.sheet-delete'));
      const date = pane.querySelector('.sheet-date');
      date.click();
      const find = (selector) => document.querySelector('.sheet-time-picker ' + selector);
      (await waitFor(() => find('.hh-date-input-trigger'))).click();
      const day = await waitFor(() =>
        find('.flatpickr-day:not(.flatpickr-disabled):not(.prevMonthDay)'),
      );
      day.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
      day.click();
      (await waitFor(() => find('.sheet-save:enabled'))).click();
      await waitFor(
        () => !find('.sheet-save') && pane.querySelector('.sheet-actions .sheet-save:enabled'),
      );
      pane.querySelector('.task-criteria-line button').click();
      await waitFor(() => pane.querySelectorAll('.task-criteria-line').length === 1);
      await changeLanguage('zh-CN');
      assert(pane.querySelectorAll('.task-criteria-line').length === 1, 'Lost the criteria draft');
      pane.querySelector('.sheet-actions .sheet-save').click();
      await waitFor(() => edits.length);
      assert(
        edits.length === 1 &&
          edits[0].revision === 1 &&
          edits[0].patch.dueAt &&
          edits[0].patch.doneWhen.set.join() === 'Record',
        'Expected one revision for time and criteria',
      );
      return;
    }
    if (mode === 'toast') {
      await verifyToast(
        failTask,
        /Couldn’t confirm task updates \(1\)/,
        /有 1 个事项的更新结果尚未确认/,
      );
      return;
    }
    if (mode === 'confirmation') {
      await verifyToast(failConfirmation, /Your reply is still here/, /答复已保留/);
      assert(
        item('.item-footer button', '重试同一答复'),
        'Dismissing a toast changed the retry action',
      );
      assert(
        confirmationRequests.length === 4 &&
          confirmationRequests.every(
            ([id, reply]) =>
              id === '2' &&
              reply.confirmationId === confirmationId &&
              reply.expectedRevision === 1 &&
              reply.decision === 'approve' &&
              reply.feedback === '',
          ),
        'Dismissing a toast or changing language changed the confirmation reply',
      );
      return;
    }
    if (mode === 'empty') match(text(), /No tasks yet/);
    else {
      match(text(), /In progress/);
      match(text(), /Needs approval/);
      match(root.querySelector('#item-status-2').textContent, /Awaiting confirmation/);
      assert(
        taskTitles().join('|') === '批准发布说明？|用户写的任务|In-flight task',
        'Unexpected default task order',
      );
      assert(
        taskRequests.some((request) => request.slice(2).join(':') === 'needs_me:open'),
        'Missing needs_me request',
      );
      const details = await openItem('用户写的任务');
      match(details.querySelector('.item-task-meta').textContent, /To doMe/);
      match(details.innerText, /用户写的任务[\s\S]*用户写的描述/);
      await closeItem();
      await checkTaskFilter('Assigned to me', 'human', [
        '用户写的任务',
        'In-flight task',
        'Completed task',
      ]);
      await checkTaskFilter('Assigned to Nova', 'agent', [
        '批准发布说明？',
        'Agent task',
        'Closed task',
      ]);
      const labels = root.querySelectorAll('.items-results .item-assignee-label');
      assert(
        labels.length === 3 &&
          [...labels].every((row) => row.textContent.trim() === 'Assigned to Nova'),
        'Task rows must show the current agent name',
      );
      const agentDetail = await openItem('Agent task');
      match(agentDetail.querySelector('.item-task-meta').textContent, /To doNova/);
      match(agentDetail.innerText, /Agent task/);
      await closeItem();
      await checkTaskFilter('All', 'all', [
        '批准发布说明？',
        '用户写的任务',
        'Agent task',
        'In-flight task',
        'Completed task',
        'Closed task',
      ]);
      for (const [group, label] of [
        ['done', 'Completed'],
        ['closed', 'Closed'],
      ]) {
        const heading = root.querySelector('#items-heading-' + group);
        assert(heading.textContent.trim().startsWith(label), 'Unexpected task group label');
        item('.items-states button', label).click();
        assert(document.activeElement === heading.closest('section'), 'Task navigation lost focus');
        assert(
          taskRequests.some((request) => request.slice(2).join(':') === 'all:' + group),
          'Missing task group request',
        );
      }
      await waitFor(() => text().includes('Completed task') && text().includes('Closed task'));
      const before = taskTitles().join('|');
      const reads = taskRequests.length;
      await changeLanguage('zh-CN');
      assert(
        !taskRequests.slice(reads).some((request) => request[2] !== 'all'),
        'Locale changed the requested task filter',
      );
      assert(
        root.querySelector('.items-switch button[data-selected=true]')?.textContent.trim() ===
          '全部',
        'Locale changed selection',
      );
      assert(taskTitles().join('|') === before, 'Locale changed the task order or membership');
      return;
    }
  } else if (screen === 'skills') {
    match(text(), /用户自定义技能说明/);
    match(text(), /第三方技能说明/);
    searchSkills('第三方技能说明');
    await waitFor(
      () => text().includes('imported-skill') && !text().includes('用户自定义技能说明'),
    );
    searchSkills('');
    await waitFor(() => text().includes('用户自定义技能说明'));
    item('[role=tab]', 'Official').click();
    await waitFor(() => root.querySelector('.skill-row')?.textContent.includes('hh-goal'));
    if (mode !== 'search')
      match(
        root.querySelector('.skill-description').textContent,
        /^Queries and one-off collaboration do not require creating a goal\. Create, advance, update, and report on goals\./,
      );
    async function findGoalSkill() {
      searchSkills('no-such-skill-description');
      await waitFor(() => !root.querySelector('.skill-row'));
      searchSkills('临时协作');
      await waitFor(() => root.querySelector('.skill-row')?.textContent.includes('hh-goal'));
    }
    await findGoalSkill();
    await changeLanguage('zh-CN');
    await findGoalSkill();
    if (mode !== 'search') match(text(), /查询和临时协作不要求创建目标/);
    return;
  }
  await changeLanguage('zh-CN');
  match(text(), /需我处理/);
}

if (new URLSearchParams(location.search).has('verify')) {
  verify().then(
    () => (document.body.dataset.verification = 'passed'),
    (error) => {
      document.body.dataset.verification = 'failed';
      document.querySelector('#result').textContent = error.message;
    },
  );
}
