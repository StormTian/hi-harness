import {
  CHAT_ATTACHMENT_MAX_PER_MESSAGE,
  attachmentMarkdown,
} from '@hi-harness/contracts/chat-attachment';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import ts from 'typescript';

function loadRendererModule(path, require) {
  const source = readFileSync(new URL('../src/renderer/' + path, import.meta.url), 'utf8');
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
    },
  });
  const mod = { exports: {} };
  new Function('exports', 'module', 'require', outputText)(mod.exports, mod, require);
  return mod.exports;
}

const loadSearchModule = () => loadRendererModule('pages/chat/conversation-search.ts');

const {
  cleanSearchSnippet,
  buildLocalConversationHits,
  fuseHybridConversationHits,
  createNavigationIntentGuard,
} = loadSearchModule();

test('cleanSearchSnippet strips system prompt boilerplate instead of showing raw prompts', () => {
  assert.equal(cleanSearchSnippet('You are hi bot, the user personal assistant...'), '');
  assert.equal(
    cleanSearchSnippet('<current_user_profile> Hi 眼中的你 </current_user_profile>'),
    '',
  );
  assert.equal(
    cleanSearchSnippet('<INSTRUCTIONS>secret</INSTRUCTIONS> 排查启动慢的真正瓶颈在 Runtime 初始化'),
    '排查启动慢的真正瓶颈在 Runtime 初始化',
  );
});

test('fuseHybridConversationHits merges local title, BM25 recent messages, and vector recall via RRF', () => {
  const ctx = {
    agentName: '小嗨',
    mainPreview: '每日推送已启用',
    goals: [
      { goalId: 'goal-1', title: '每日同步 GitHub Trending', state: 'active', updatedAt: '' },
    ],
    sidechats: [
      {
        conversationId: 'sc-1',
        title: '排查启动性能',
        profileId: 'codex',
        folderId: null,
        archived: false,
        createdAt: '2026-12-17T08:00:00Z',
        runtimeKind: 'codex',
      },
      {
        conversationId: 'sc-2',
        title: '重构配色变量',
        profileId: 'antigravity',
        folderId: null,
        archived: false,
        createdAt: '2026-12-17T07:00:00Z',
        runtimeKind: 'antigravity',
      },
    ],
  };

  ctx.sidechats.push({ ...ctx.sidechats[0], conversationId: 'legacy', external: true });
  const local = buildLocalConversationHits('启动', ctx);
  assert.ok(!local.some((hit) => hit.conversationId === 'legacy'));
  const recent = [
    {
      conversation: { sourceKind: 'agent-main', connectionId: 'main', conversationId: 'sc-1' },
      messageId: 'm-1',
      sourceRevision: 1,
      text: 'startup-coordinator 延迟从 2.4s 降到了 320ms',
      sentAt: '2026-12-17T09:00:00Z',
    },
  ];
  const memory = [
    {
      memoryId: 'm1',
      type: null,
      revision: 1,
      chunkId: 'c1',
      content: '优化了桌面冷启动耗时，去掉阻塞探活',
      headingPath: [],
      source: { kind: 'conversation', id: 's1', conversationId: 'sc-1' },
      sourceSpan: { start: 0, end: 18 },
      matchedBy: ['vector'],
      rankScore: 0.91,
    },
    {
      memoryId: 'm2',
      type: null,
      revision: 1,
      chunkId: 'c2',
      content: '设计 token 对齐暗色主题背景',
      headingPath: [],
      source: { kind: 'conversation', id: 's2', conversationId: 'sc-2' },
      sourceSpan: { start: 0, end: 12 },
      matchedBy: ['vector'],
      rankScore: 0.62,
    },
  ];

  recent.push({
    ...recent[0],
    conversation: { ...recent[0].conversation, conversationId: 'legacy' },
  });
  const fused = fuseHybridConversationHits(local, recent, memory, ctx);
  assert.ok(!fused.some((hit) => hit.conversationId === 'legacy'));
  assert.equal(fused[0].conversationId, 'sc-1');
  assert.ok(fused[0].matchKinds.includes('title'));
  assert.ok(fused[0].matchKinds.includes('keyword'));
  assert.ok(fused[0].matchKinds.includes('vector'));
  assert.match(fused[0].snippet, /startup-coordinator/);
  assert.equal(fused.filter((item) => item.conversationId === 'sc-1').length, 1);
  assert.equal(
    fused.some((item) => item.conversationId === 'sc-2'),
    true,
  );
});

test('changing query from A to B ignores stale remote hits from query A before B resolves', () => {
  const ctx = {
    agentName: 'Hi',
    goals: [],
    sidechats: [
      {
        conversationId: 'alpha-chat',
        title: 'Alpha rollout',
        profileId: 'codex',
        folderId: null,
        archived: false,
        createdAt: '2026-12-17T08:00:00Z',
      },
      {
        conversationId: 'beta-chat',
        title: 'Beta deployment',
        profileId: 'codex',
        folderId: null,
        archived: false,
        createdAt: '2026-12-17T09:00:00Z',
      },
    ],
  };

  // Remote results still belong to query 'alpha', while user already replaced input with 'beta'.
  const remoteState = {
    query: 'alpha',
    items: [
      {
        memoryId: 'm-alpha',
        type: null,
        revision: 1,
        chunkId: 'c-alpha',
        content: 'Alpha rollout details',
        headingPath: [],
        source: { kind: 'conversation', id: 's-alpha', conversationId: 'alpha-chat' },
        sourceSpan: { start: 0, end: 21 },
        matchedBy: ['vector'],
        rankScore: 0.99,
      },
    ],
  };

  const currentQuery = 'beta';
  const local = buildLocalConversationHits(currentQuery, ctx);
  const matchedMemory = remoteState.query === currentQuery ? remoteState.items : [];
  const fused = fuseHybridConversationHits(local, [], matchedMemory, ctx);
  assert.equal(fused.length, 1);
  assert.equal(fused[0].conversationId, 'beta-chat');
});

for (const mode of ['text', 'image', 'mixed', 'manual']) {
  test(
    'NewSidechatPage retries the same opening ' + mode + ' without manually renaming the draft',
    () => checkOpeningRetry(mode),
  );
}
test('NewSidechatPage saves a retry without leaving a newer selection', () =>
  checkOpeningRetry('text', true));

async function checkOpeningRetry(mode, superseded = false) {
  const navigationGuard = createNavigationIntentGuard();
  const explicitTitle = mode === 'manual' ? '新旁聊' : 'Explicit title';
  const file = { kind: 'image', name: 'demo.png', path: '/demo/.hh-attachments/example/demo.png' };
  let selection = [file];
  const commands = [];
  const source = readFileSync(
    new URL('../src/renderer/pages/chat/new-sidechat-page.tsx', import.meta.url),
    'utf8',
  );
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      jsx: ts.JsxEmit.ReactJSX,
    },
  });

  const slots = [];
  let cursor = 0;
  const hooks = {
    useState(initial) {
      const i = cursor++;
      if (!(i in slots)) slots[i] = typeof initial === 'function' ? initial() : initial;
      return [
        slots[i],
        (v) => {
          slots[i] = typeof v === 'function' ? v(slots[i]) : v;
        },
      ];
    },
    useRef(initial) {
      const i = cursor++;
      return (slots[i] ??= { current: initial });
    },
    useMemo: (fn) => fn(),
    useEffect() {},
  };
  const jsx = (type, props) => ({ type, props: props ?? {} });
  const exp = {};
  new Function('require', 'exports', outputText)((id) => {
    if (id === '@hi-harness/contracts/chat-attachment') return { CHAT_ATTACHMENT_MAX_PER_MESSAGE };
    if (id.endsWith('attachment-drafts.js')) return { AttachmentDrafts: 'AttachmentDrafts' };
    if (id.endsWith('attachments.js'))
      return {
        chooseChatFiles: async () => selection,
        attachmentMarkdown,
      };
    if (id === 'react') return hooks;
    if (id === 'react/jsx-runtime') return { jsx, jsxs: jsx, Fragment: 'Fragment' };
    if (id.endsWith('locale.js')) return { t: (k) => k };
    if (id.endsWith('model-favorites.js')) return { useModelFavorites: () => ({}) };
    if (id.endsWith('use-runtime-catalogs.js'))
      return {
        useRuntimeCatalogs: () => ({
          profiles: [{ profileId: 'codex', kind: 'codex', hostId: '', availability: 'ready' }],
          catalogs: new Map(),
          loadSelectableProfiles() {},
          ensureCatalog() {},
        }),
      };
    return new Proxy({}, { get: (_t, k) => k });
  }, exp);

  const drafts = [];
  const sends = [];
  let failFirstSend = true;
  const created = [];
  const prevWindow = globalThis.window;
  globalThis.window = new EventTarget();

  try {
    const render = () => {
      cursor = 0;
      let textarea;
      let form, picker, submit, alert;
      const walk = (node) => {
        if (!node || typeof node !== 'object') return;
        if (Array.isArray(node)) return node.forEach(walk);
        if (node.type === 'textarea') textarea = node.props;
        if (node.props?.className?.includes('composer-add')) picker = node.props;
        if (node.props?.role === 'alert') alert = node.props.children;
        if (node.props?.type === 'submit') submit = node.props;
        if (node.type === 'form') form = node.props;
        walk(node.props?.children);
      };
      walk(
        exp.NewSidechatPage({
          navigationGuard,
          client: {
            async createHistoryDraft(profileId, clientConversationId) {
              drafts.push({ profileId, clientConversationId });
              const recovered = (mode === 'mixed' || mode === 'manual') && sends.length > 0;
              return {
                conversationId: 'conv-1',
                profileId,
                ...(recovered ? { title: explicitTitle } : {}),
                messages: recovered ? [{ ...sends[0], role: 'user', id: 'persisted' }] : [],
              };
            },
            async manageSidechats(command) {
              commands.push(command.action);
            },
            async send(conversationId, text, clientMessageId) {
              sends.push({ conversationId, text, clientMessageId });
              if (failFirstSend) {
                failFirstSend = false;
                throw new Error('receipt_lost');
              }
            },
          },
          scopeKey: 'local',
          agentName: 'Hi',
          sources: [{ kind: 'codex', profileId: 'codex' }],
          harnessRevision: 0,
          modelSettingsRevision: 0,
          onCreated: (snap) => created.push(snap),
          onClearProject() {},
          onOpenSettings() {},
        }),
      );
      return { textarea, form, picker, submit, alert };
    };

    const flush = () => new Promise((resolve) => setImmediate(resolve));

    const text = mode === 'image' ? '' : 'Investigate startup latency';
    if (text) render().textarea.onChange({ target: { value: text } });
    if (mode !== 'text') {
      assert.ok(render().picker);
      render().picker.onClick();
      await flush();
    }
    if (mode === 'image') {
      selection = Array.from({ length: CHAT_ATTACHMENT_MAX_PER_MESSAGE }, (_, i) => ({
        ...file,
        path: file.path + i,
      }));
      render().picker.onClick();
      await flush();
      assert.equal(render().alert, 'desktop.attachments.limit');
    }
    assert.equal(render().submit.disabled, false);
    render().form.onSubmit({ preventDefault() {} });
    await flush();
    assert.equal(created.length, 0);
    assert.equal(drafts.length, 1);
    assert.equal(sends.length, 1);

    // Retry the same submission: both IDs must be reused verbatim.
    render().form.onSubmit({ preventDefault() {} });
    if (superseded) navigationGuard.advance();
    await flush();
    assert.equal(created.length, superseded ? 0 : 1);
    if (superseded) {
      assert.equal(render().textarea.value, '');
      assert.equal(render().textarea.disabled, false);
    }
    assert.equal(drafts.length, 2);
    assert.equal(sends.length, 2);
    const expected = [text, mode === 'text' ? '' : attachmentMarkdown(file)]
      .filter(Boolean)
      .join('\n\n');
    assert.deepEqual(
      sends.map((s) => s.text),
      [expected, expected],
    );
    if (!superseded) {
      assert.equal(created[0].messages.length, 1);
      if (mode === 'mixed' || mode === 'manual') {
        assert.equal(created[0].messages[0].id, 'persisted');
        assert.equal(created[0].title, explicitTitle);
      }
      assert.equal(created[0].messages[0].text, expected);
    }
    assert.deepEqual(commands, []);
    assert.equal(drafts[1].clientConversationId, drafts[0].clientConversationId);
    assert.equal(sends[1].clientMessageId, sends[0].clientMessageId);
  } finally {
    globalThis.window = prevWindow;
  }
}

test('ConversationSearchPalette pressing Enter after changing query A to B ignores stale A remote hits before B resolves', async () => {
  const source = readFileSync(
    new URL('../src/renderer/pages/chat/conversation-search-palette.tsx', import.meta.url),
    'utf8',
  );
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      jsx: ts.JsxEmit.ReactJSX,
    },
  });

  const slots = [];
  const effectDeps = [];
  let cursor = 0;
  let effectCursor = 0;
  let pendingEffects = [];
  const hooks = {
    useState(initial) {
      const i = cursor++;
      if (!(i in slots)) slots[i] = typeof initial === 'function' ? initial() : initial;
      return [
        slots[i],
        (v) => {
          slots[i] = typeof v === 'function' ? v(slots[i]) : v;
        },
      ];
    },
    useRef(initial) {
      const i = cursor++;
      return (slots[i] ??= { current: initial });
    },
    useMemo: (fn) => fn(),
    useEffect(fn, deps) {
      const i = effectCursor++;
      const prev = effectDeps[i];
      const changed = !prev || !deps || deps.some((d, idx) => !Object.is(d, prev[idx]));
      if (changed) {
        effectDeps[i] = deps;
        pendingEffects.push(fn);
      }
    },
  };

  let resolveBetaRecall;
  const searchModule = loadSearchModule();
  const jsx = (type, props) => ({ type, props: props ?? {} });
  const exp = {};
  new Function('require', 'exports', outputText)((id) => {
    if (id === 'react') return hooks;
    if (id === 'react/jsx-runtime') return { jsx, jsxs: jsx, Fragment: 'Fragment' };
    if (id === 'react-dom') return { createPortal: (node) => node };
    if (id.endsWith('locale.js')) return { t: (k) => k, useDesktopLanguage: () => 'en-US' };
    if (id.endsWith('conversation-search.js')) return searchModule;
    if (id.endsWith('use-backdrop-dismiss.js'))
      return loadRendererModule('ui/use-backdrop-dismiss.ts', (name) => {
        assert.equal(name, 'react');
        return hooks;
      });
    if (id.endsWith('chat-timeline.js')) return { sidechatDisplayTitle: (s) => s.title || '' };
    if (id.endsWith('harness-settings.js')) return { runtimeIcons: {} };
    if (id.endsWith('chat-client.js'))
      return {
        memoryClient: {
          async recallRecentMessages({ query }) {
            if (query === 'alpha') {
              return {
                items: [
                  {
                    conversation: {
                      sourceKind: 'agent-main',
                      connectionId: 'main',
                      conversationId: 'alpha-chat',
                    },
                    content: 'Alpha rollout details',
                    occurredAt: '2026-12-17T08:00:00Z',
                  },
                ],
              };
            }
            return await new Promise((resolve) => {
              resolveBetaRecall = () => resolve({ items: [] });
            });
          },
          async recall({ query }) {
            if (query === 'alpha') {
              return {
                items: [
                  {
                    memoryId: 'm-alpha',
                    type: null,
                    revision: 1,
                    chunkId: 'c-alpha',
                    content: 'Alpha rollout details',
                    headingPath: [],
                    source: { kind: 'conversation', id: 's-alpha', conversationId: 'alpha-chat' },
                    sourceSpan: { start: 0, end: 21 },
                    matchedBy: ['vector'],
                    rankScore: 0.99,
                  },
                ],
              };
            }
            return await new Promise(() => {});
          },
        },
      };
    return new Proxy({}, { get: (_t, k) => k });
  }, exp);

  const timers = [];
  const prevSetTimeout = globalThis.setTimeout;
  const prevClearTimeout = globalThis.clearTimeout;
  const prevDocument = globalThis.document;
  globalThis.document = { body: {} };
  globalThis.setTimeout = (fn) => {
    timers.push(fn);
    return timers.length;
  };
  globalThis.clearTimeout = () => {};

  const opened = [];
  const sidechatClient = {
    async sidechats() {
      return {
        folders: [],
        sources: [],
        sessions: [
          {
            conversationId: 'alpha-chat',
            title: 'Alpha rollout',
            profileId: 'codex',
            folderId: null,
            archived: false,
            createdAt: '2026-12-17T08:00:00Z',
          },
          {
            conversationId: 'beta-chat',
            title: 'Beta deployment',
            profileId: 'codex',
            folderId: null,
            archived: false,
            createdAt: '2026-12-17T09:00:00Z',
          },
        ],
      };
    },
  };

  try {
    const flush = () => new Promise((resolve) => setImmediate(resolve));
    const render = () => {
      cursor = 0;
      effectCursor = 0;
      pendingEffects = [];
      let input;
      let onKeyDown;
      const walk = (node) => {
        if (!node || typeof node !== 'object') return;
        if (Array.isArray(node)) return node.forEach(walk);
        if (node.type === 'input') input = node.props;
        if (typeof node.props?.onKeyDown === 'function') onKeyDown = node.props.onKeyDown;
        walk(node.props?.children);
      };
      walk(
        exp.ConversationSearchPalette({
          open: true,
          onClose() {},
          client: sidechatClient,
          agentName: 'Hi',
          goals: [],
          onOpenMain() {},
          onOpenGoal() {},
          onOpenSidechat: (id) => opened.push(id),
          onNewSidechat() {},
        }),
      );
      for (const fn of pendingEffects) fn();
      return { input, onKeyDown };
    };

    // Mount & load sidechat workspace
    render();
    await flush();

    // Type query A ('alpha') and let its remote search resolve
    render().input.onChange({ target: { value: 'alpha' } });
    render();
    timers.pop()?.();
    await flush();

    // Replace query with B ('beta') and press Enter BEFORE B's delayed response arrives
    render().input.onChange({ target: { value: 'beta' } });
    const afterB = render();
    afterB.onKeyDown({ key: 'Enter', nativeEvent: { isComposing: false }, preventDefault() {} });

    assert.deepEqual(opened, ['beta-chat']);
    resolveBetaRecall?.();
  } finally {
    globalThis.setTimeout = prevSetTimeout;
    globalThis.clearTimeout = prevClearTimeout;
    globalThis.document = prevDocument;
  }
});

test('navigation intent guard discards delayed open of A after B is selected', async () => {
  const guard = createNavigationIntentGuard();
  let active = 'main';
  let resolveA;
  const openA = guard.openLatest(
    () =>
      new Promise((resolve) => {
        resolveA = () => resolve('sidechat-A');
      }),
    (target) => {
      active = target;
    },
  );

  // User picks B while A is still loading
  guard.advance();
  active = 'sidechat-B';

  // Delayed lookup for A finishes afterwards
  resolveA();
  const applied = await openA;
  assert.equal(applied, false);
  assert.equal(active, 'sidechat-B');
});

test('only the current search or main-chat sidechat link can report a failed lookup', async () => {
  const guard = createNavigationIntentGuard();
  const fail = async () => {
    throw new Error('not_found');
  };
  const stale = guard.openLatest(fail, assert.fail);
  guard.advance();
  assert.equal(await stale, false);
  await assert.rejects(guard.openLatest(fail, assert.fail), /not_found/);
});
