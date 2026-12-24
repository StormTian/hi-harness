import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import ts from 'typescript';
import { stripSidechatSystemText } from '@hi-harness/contracts';

function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

function loadSource(name, require) {
  const source = readFileSync(
    new URL('../src/renderer/pages/chat/' + name, import.meta.url),
    'utf8',
  );
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      jsx: ts.JsxEmit.ReactJSX,
    },
  });
  const module = { exports: {} };
  new Function('require', 'module', 'exports', outputText)(require, module, module.exports);
  return module.exports;
}

// Exercise the real component's callbacks with controlled hooks and network responses.
// Child controls remain element descriptors; this does not test browser rendering or focus.
function sidebar(t, client) {
  const slots = [];
  let cursor = 0;
  let effects = [];
  const hooks = {
    useState(initial) {
      const index = cursor++;
      if (!(index in slots)) slots[index] = typeof initial === 'function' ? initial() : initial;
      return [
        slots[index],
        (value) => {
          slots[index] = typeof value === 'function' ? value(slots[index]) : value;
        },
      ];
    },
    useRef(initial) {
      const index = cursor++;
      return (slots[index] ??= { current: initial });
    },
    useEffect(effect, dependencies) {
      const index = cursor++;
      const previous = slots[index];
      if (!previous || dependencies.some((value, i) => value !== previous.dependencies[i])) {
        slots[index] = { dependencies };
        effects.push(() => {
          previous?.cleanup?.();
          slots[index].cleanup = effect();
        });
      }
    },
  };
  const jsx = (type, props) => ({ type, props: props ?? {} });
  const components = new Proxy({}, { get: (_target, key) => key });
  const helpers = loadSource('sidechat-create.ts', () => {
    throw new Error('Unexpected helper import');
  });
  function resolve(name) {
    if (name === '@hi-harness/contracts') return { stripSidechatSystemText };
    if (name === 'react') return hooks;
    if (name === 'react/jsx-runtime') return { jsx, jsxs: jsx, Fragment: 'Fragment' };
    if (name.endsWith('sidechat-create.js')) return helpers;
    if (name.endsWith('sidechat-fork.js')) return fork;
    if (name.endsWith('chat-client.js')) return { runtimeConnection: { isConnected: () => true } };
    if (name.endsWith('locale.js')) return { t: (key) => key };
    if (name.endsWith('chat-timeline.js')) return loadSource('chat-timeline.ts', resolve);
    if (name.endsWith('reference-draft.js')) return { referenceDraftText: (text) => text };
    if (name.endsWith('sidechat-empty-copy.js'))
      return { sidechatEmptyCopy: () => ({ title: 'empty' }) };
    if (name.endsWith('project-picker.js'))
      return {
        ProjectSwitcherPopover: 'ProjectSwitcherPopover',
        projectMonogram: (value) => value.slice(0, 2).toUpperCase(),
        projectTone: () => 'purple',
        readProjectMeta: () => ({}),
      };
    return components;
  }
  const fork = loadSource('sidechat-fork.tsx', resolve);
  const { Sidechats } = loadSource('sidechats.tsx', resolve);
  const { createNavigationIntentGuard } = loadSource('conversation-search.ts', resolve);
  const previousWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const events = new EventTarget();
  Object.defineProperty(globalThis, 'window', { configurable: true, value: events });
  t.after(() => {
    for (const slot of slots) slot?.cleanup?.();
    if (previousWindow) Object.defineProperty(globalThis, 'window', previousWindow);
    else delete globalThis.window;
  });
  const opened = [];
  const props = {
    client,
    navigationGuard: createNavigationIntentGuard(),
    visible: true,
    seenMessages: new Map(),
    query: '',
    children: null,
    onQueryChange() {},
    onOpen: (chat) => opened.push(chat),
    onArchived() {},
    onConfigureRuntime() {},
  };
  let tree;
  function render(changes = {}) {
    Object.assign(props, changes);
    cursor = 0;
    tree = Sidechats(props);
    const pending = effects;
    effects = [];
    pending.forEach((effect) => effect());
    return tree;
  }
  function find(node, predicate) {
    if (Array.isArray(node)) return node.map((child) => find(child, predicate)).find(Boolean);
    if (!node || typeof node !== 'object') return;
    return predicate(node) ? node : find(node.props?.children, predicate);
  }
  return {
    render,
    opened,
    guard: props.navigationGuard,
    copyAction() {
      const row = find(tree, (node) => node.props?.className === 'sidechat-open');
      row.props.onContextMenu({
        currentTarget: { getBoundingClientRect: () => ({ left: 0, bottom: 0 }) },
        preventDefault() {},
      });
      render();
      const menu = find(tree, (node) => node.type?.name === 'SidechatMenu');
      return find(
        menu.type(menu.props),
        (node) =>
          node.props?.role === 'menuitem' &&
          node.props.children.includes('desktop.chat.copyCurrent'),
      )?.props;
    },
    forkNotice: () =>
      find(
        tree,
        (node) =>
          node.type === 'FeedbackToast' && node.props?.children === 'desktop.chat.forkUnconfirmed',
      )?.props,
    changed: () => events.dispatchEvent(new Event('hh-sidechats-changed')),
    invalidate: (...ids) =>
      events.dispatchEvent(new CustomEvent('hh-sidechats-changed', { detail: ids })),
    action: (name) =>
      find(tree, (node) => node.props?.['aria-label'] === 'desktop.sidechats.' + name)?.props,
    row: (title) => find(tree, (node) => node.props?.['data-ui-tooltip'] === title)?.props,
    section: (name) =>
      find(
        tree,
        (node) =>
          node.type === 'button' &&
          node.props['aria-expanded'] !== undefined &&
          JSON.stringify(node).includes('desktop.sidechats.' + name),
      )?.props,
    menu: () => find(tree, (node) => node.type === 'SidechatCreateMenu').props,
    projects: () =>
      find(tree, (node) => node.type === 'ProjectSwitcherPopover')?.props?.projects ?? [],
    editor: () => find(tree, (node) => node.type?.name === 'SidechatEditor')?.props,
    text: () => JSON.stringify(tree),
  };
}

const tick = () => new Promise((resolve) => setImmediate(resolve));
const source = { kind: 'codex', profileId: 'codex' };
const workspace = (title) => ({
  sources: [source],
  folders: [],
  pendingOrigins: 0,
  sessions: title
    ? [
        {
          conversationId: 'existing',
          title,
          profileId: 'codex',
          folderId: null,
          archived: false,
          createdAt: '',
        },
      ]
    : [],
});

async function copySidebar(t, forkSidechat, session = { profileId: 'pi', canCopy: true }) {
  const plan = workspace('Plan');
  plan.sources = [{ kind: session.profileId, profileId: session.profileId }];
  Object.assign(plan.sessions[0], session);
  const ui = sidebar(t, { sidechats: async () => plan, forkSidechat });
  const rect = Object.getOwnPropertyDescriptor(globalThis, 'DOMRect');
  Object.defineProperty(globalThis, 'DOMRect', { configurable: true, value: class {} });
  t.after(() => {
    if (rect) Object.defineProperty(globalThis, 'DOMRect', rect);
    else delete globalThis.DOMRect;
  });
  ui.render();
  await tick();
  ui.render();
  return ui;
}

test('a sidebar selection retires a pending reminder even when the new lookup rejects', async (t) => {
  const read = deferred();
  const ui = sidebar(t, { sidechats: async () => workspace('Plan'), get: () => read.promise });
  ui.render();
  await tick();
  ui.render();
  const retired = [];
  const reminder = ui.guard.beginLookup(() => retired.push('reminder'));
  ui.row('Plan').onClick();
  assert.deepEqual(retired, ['reminder']);
  read.reject(new Error('offline'));
  await tick();
  assert.deepEqual(ui.opened, []);
  assert.equal(ui.guard.isCurrent(reminder), false);
  ui.guard.advance();
  assert.deepEqual(retired, ['reminder']);
});

test('a pending sidebar lookup cannot reopen a chat after a newer pet selection', async (t) => {
  const read = deferred();
  const ui = sidebar(t, { sidechats: async () => workspace('Plan'), get: () => read.promise });
  ui.render();
  await tick();
  ui.render();
  ui.row('Plan').onClick();
  const reminder = ui.guard.advance();
  read.resolve({ conversationId: 'existing' });
  await tick();
  assert.deepEqual(ui.opened, []);
  assert.ok(ui.guard.isCurrent(reminder));
});

for (const action of ['rename', 'archive']) {
  test(
    action + ' submitted during a reminder lookup cannot replace it with the old chat',
    async (t) => {
      const calls = [];
      const ui = sidebar(t, {
        sidechats: async () => workspace('Plan'),
        manageSidechats: async () => {
          calls.push(action);
        },
        get: async () => {
          calls.push('unexpected refresh');
          throw new Error('offline');
        },
      });
      ui.render({ selectedId: 'existing', onArchived: () => calls.push('main') });
      await tick();
      ui.render();
      ui.menu().onCreateFolder({});
      ui.render();
      const reminder = ui.guard.beginLookup(() => calls.push('cancel'));
      await ui
        .editor()
        .manage({ action, conversationId: 'existing', name: 'Renamed', archived: true });
      ui.render();
      assert.ok(ui.guard.isCurrent(reminder));
      assert.deepEqual(calls, [action]);
      assert.equal(ui.row('Plan'), undefined);
      if (action === 'rename') assert.ok(ui.row('Renamed'));
      assert.deepEqual(ui.opened, []);
    },
  );
}

for (const source of ['pet', 'sidebar']) {
  for (const order of ['failure-first', 'archive-first', 'success', 'restore']) {
    test(source + ' lookup and current chat archive: ' + order, async (t) => {
      const read = deferred(),
        write = deferred();
      const moved = [];
      const list = workspace('Plan');
      list.sessions.push({ ...list.sessions[0], conversationId: 'other', title: 'New' });
      const ui = sidebar(t, {
        sidechats: async () => list,
        manageSidechats: () => write.promise,
        get: () => read.promise,
      });
      const move = (id) => {
        moved.push(id);
        ui.guard.advance();
      };
      ui.render({
        selectedId: 'existing',
        onArchived: () => move('main'),
        onOpen: (chat) => move(chat.conversationId),
      });
      await tick();
      ui.render();
      if (source === 'sidebar') ui.row('New').onClick();
      const intent = source === 'pet' ? ui.guard.beginLookup() : ui.guard.capture();
      ui.render();
      ui.menu().onCreateFolder({});
      ui.render();
      const archive = (archived) =>
        ui.editor().manage({ action: 'archive', conversationId: 'existing', archived });
      const result = archive(true);
      const complete = async () => {
        if (source === 'pet') {
          assert.ok(ui.guard.isCurrent(intent));
          if (order === 'success') move('other');
          else ui.guard.endLookup(intent);
        } else {
          if (order === 'success') read.resolve({ conversationId: 'other' });
          else read.reject(new Error('offline'));
          await tick();
        }
      };
      if (order === 'failure-first') await complete();
      assert.deepEqual(moved, []);
      write.resolve();
      await result;
      if (order !== 'failure-first') {
        assert.deepEqual(moved, []);
        if (order === 'restore') await archive(false);
        await complete();
      }
      ui.render();
      assert.equal(Boolean(ui.row('Plan')), order === 'restore');
      assert.deepEqual(moved, order === 'restore' ? [] : [order === 'success' ? 'other' : 'main']);
    });
  }
}

test('a confirmed archive can still return to main when no selection is pending', async (t) => {
  const archived = [];
  const ui = sidebar(t, {
    sidechats: async () => workspace('Plan'),
    manageSidechats: async () => {},
  });
  ui.render({ selectedId: 'existing', onArchived: (id) => archived.push(id) });
  await tick();
  ui.render();
  ui.menu().onCreateFolder({});
  ui.render();
  await ui.editor().manage({ action: 'archive', conversationId: 'existing', archived: true });
  assert.deepEqual(archived, ['existing']);
});

for (const action of ['rename', 'archive', 'create', 'editor-create']) {
  test(
    'a confirmed ' + action + ' updates the list without leaving a newer destination',
    async (t) => {
      const write = deferred();
      const calls = [];
      const ui = sidebar(t, {
        sidechats: async () => workspace('Plan'),
        profiles: async () => [{ profileId: 'codex', availability: 'ready' }],
        get: async (id) => ({ conversationId: id }),
        createHistoryDraft: () => {
          calls.push('draft');
          return write.promise;
        },
        manageSidechats: (command) => {
          calls.push(command.action);
          return write.promise;
        },
      });
      const archived = [];
      ui.render({ selectedId: 'existing', onArchived: (id) => archived.push(id) });
      await tick();
      ui.render();
      const previous = ui.guard.capture();
      if (action === 'create') {
        ui.menu().onCreateChat({});
      } else {
        ui.menu().onCreateFolder({});
        ui.render();
        if (action === 'editor-create') void ui.editor().onCreate('codex', 'request-id');
        else
          void ui
            .editor()
            .manage({ action, conversationId: 'existing', name: 'Renamed', archived: true });
      }
      await tick();
      const creating = action.endsWith('create');
      assert.deepEqual(calls, [creating ? 'draft' : action]);
      assert.equal(ui.guard.isCurrent(previous), !creating);
      const reminder = ui.guard.advance();
      write.resolve({
        conversationId: 'saved',
        title: 'Saved',
        profileId: 'codex',
        model: { id: 'default' },
      });
      await tick();
      ui.render();
      assert.ok(ui.guard.isCurrent(reminder));
      assert.deepEqual(ui.opened, []);
      assert.deepEqual(archived, []);
      if (action === 'archive') assert.equal(ui.row('Plan'), undefined);
      else assert.ok(ui.row(creating ? 'Saved' : 'Renamed'));
    },
  );
}

test('the sidebar hides copy when the session lacks the capability, even for Codex', async (t) => {
  const ui = await copySidebar(t, assert.fail, { profileId: 'codex' });
  assert.equal(ui.copyAction(), undefined);
});

test('retrying a sidebar copy reuses the request and opens only the confirmed branch', async (t) => {
  const writes = [];
  const ui = await copySidebar(t, async (input) => {
    writes.push({ ...input });
    if (writes.length === 1) throw new Error('response lost');
    return { conversationId: 'branch' };
  });
  for (let attempt = 0; attempt < 2; attempt++) {
    ui.copyAction().onClick();
    await tick();
    ui.render();
    if (attempt === 0) {
      assert.deepEqual(ui.opened, []);
      assert.equal(ui.forkNotice(), undefined);
    }
  }
  assert.equal(writes.length, 2);
  assert.equal(writes[0].conversationId, 'existing');
  assert.ok(!('messageId' in writes[0]));
  assert.ok(writes[0].requestId);
  assert.deepEqual(writes[1], writes[0]);
  assert.deepEqual(ui.opened, [{ conversationId: 'branch' }]);
});

test('an unknown copy outcome requires explicit confirmation before replacing the request', async (t) => {
  const writes = [];
  const ui = await copySidebar(t, async (input) => {
    writes.push({ ...input });
    if (writes.length === 1) throw new Error('unknown_outcome');
    if (writes.length === 2)
      throw Object.assign(new Error('request failed'), { code: 'unknown_outcome' });
    return { conversationId: 'branch' };
  });
  for (let attempt = 0; attempt < 2; attempt++) {
    ui.copyAction().onClick();
    await tick();
    ui.render();
    assert.deepEqual(ui.opened, []);
    assert.equal(ui.forkNotice().timeout, 0);
    assert.equal(ui.forkNotice().action.children, 'desktop.chat.forkAgain');
  }
  assert.deepEqual(writes[1], writes[0]);
  ui.forkNotice().action.onPress();
  await tick();
  ui.render();
  assert.equal(writes.length, 3);
  assert.ok(writes[2].requestId);
  assert.notEqual(writes[2].requestId, writes[0].requestId);
  assert.equal(writes[2].conversationId, 'existing');
  assert.ok(!('messageId' in writes[2]));
  assert.deepEqual(ui.opened, [{ conversationId: 'branch' }]);
  assert.equal(ui.forkNotice(), undefined);
});

test('New chat skips Pi without a usable model and offers it after configuration', async (t) => {
  const pi = { kind: 'pi', profileId: 'pi' };
  let sources = [pi];
  let models = [];
  const writes = [];
  const ui = sidebar(t, {
    sidechats: async () => ({ ...workspace(), sources }),
    profiles: async (kind) => [{ profileId: kind, availability: 'ready' }],
    harnessInstallation: async () => ({ pi: true }),
    models: async (id) => {
      assert.equal(id, 'pi');
      return models;
    },
    createHistoryDraft: async (profileId, conversationId) => {
      writes.push(profileId);
      return { conversationId, profileId, model: { id: 'default' } };
    },
  });
  const newChat = async () => {
    ui.menu().onCreateChat({});
    await tick();
    ui.render();
  };
  ui.render();
  await tick();
  ui.render();
  await newChat();
  assert.deepEqual(writes, []);
  assert.equal(ui.editor().runtimeStatus, 'loaded');
  assert.deepEqual(ui.editor().edit.sources, []);
  assert.equal(ui.editor().edit.needsPiModel, true);
  assert.equal(typeof ui.editor().onConfigureRuntime, 'function');
  ui.editor().onClose();

  sources = [source, pi];
  models = [{ id: 'unavailable', available: false }];
  ui.changed();
  await tick();
  ui.render();
  await newChat();
  assert.deepEqual(writes, ['codex']);
  assert.equal(ui.editor(), undefined);

  models = [{ id: 'configured' }];
  await newChat();
  // Immediately opens on the default ready runtime instead of popping up a Runtime picker.
  assert.deepEqual(writes, ['codex', 'codex']);
  assert.equal(ui.editor(), undefined);
});

test('a Pi draft retry blocked by missing models shows the configuration hint', async (t) => {
  const pi = { kind: 'pi', profileId: 'pi' };
  const writes = [];
  const ui = sidebar(t, {
    sidechats: async () => ({ ...workspace(), sources: [pi] }),
    profiles: async () => [{ profileId: 'pi', availability: 'ready' }],
    harnessInstallation: async () => ({ pi: true }),
    models: async () => [{ id: 'configured' }],
    createHistoryDraft: async (profileId, id) => {
      writes.push({ profileId, id });
      throw new Error(writes.length === 1 ? 'connection lost' : 'sidechat_model_required');
    },
  });
  ui.render();
  await tick();
  ui.render();
  ui.menu().onCreateChat({});
  await tick();
  ui.render();
  assert.equal(ui.editor().edit.unconfirmed, true);
  ui.editor().onRetry();
  await tick();
  ui.render();
  assert.deepEqual(writes, Array(2).fill({ profileId: 'pi', id: ui.editor().edit.id }));
  assert.deepEqual(ui.opened, []);
  assert.equal(ui.editor().edit.unconfirmed, undefined);
  assert.deepEqual(ui.editor().edit.sources, []);
  assert.equal(ui.editor().edit.needsPiModel, true);
});

for (const alternatives of [[source], [source, { kind: 'opencode', profileId: 'opencode' }]]) {
  test(`a rejected Pi draft retry uses ${alternatives.length} newly ready runtimes`, async (t) => {
    const pi = { kind: 'pi', profileId: 'pi' };
    let runtimeChanged = false;
    const writes = [];
    const ui = sidebar(t, {
      sidechats: async () => ({
        ...workspace(),
        sources: runtimeChanged ? [pi, ...alternatives] : [pi],
      }),
      profiles: async (kind) => [{ profileId: kind, availability: 'ready' }],
      harnessInstallation: async () => ({ pi: true }),
      models: async () => (runtimeChanged ? [] : [{ id: 'configured' }]),
      createHistoryDraft: async (profileId, id) => {
        writes.push({ profileId, id });
        if (profileId === 'pi')
          throw Error(runtimeChanged ? 'sidechat_model_required' : 'connection lost');
        return { conversationId: 'saved', profileId, model: { id: 'default' } };
      },
    });
    ui.render();
    await tick();
    ui.render();
    ui.menu().onCreateChat({});
    await tick();
    ui.render();
    assert.equal(ui.editor().edit.unconfirmed, true);
    const originalId = ui.editor().edit.id;

    runtimeChanged = true;
    ui.editor().onRetry();
    await tick();
    ui.render();
    assert.deepEqual(writes.slice(0, 2), Array(2).fill({ profileId: 'pi', id: originalId }));
    assert.deepEqual(
      writes.map(({ profileId }) => profileId),
      ['pi', 'pi', 'codex'],
    );
    assert.notEqual(writes[2].id, originalId);
    assert.deepEqual(
      ui.opened.map(({ profileId }) => profileId),
      ['codex'],
    );
    assert.equal(ui.editor(), undefined);
  });
}

for (const outcome of ['one ready runtime', 'several ready runtimes', 'lookup failure']) {
  test('closing a readiness retry ignores its late ' + outcome, async (t) => {
    const lookup = deferred();
    let attempts = 0;
    const writes = [];
    const ui = sidebar(t, {
      sidechats: async () => ({
        ...workspace(),
        sources:
          outcome === 'several ready runtimes'
            ? [source, { ...source, profileId: 'second' }]
            : [source],
      }),
      profiles: () => (++attempts === 1 ? Promise.reject(Error('offline')) : lookup.promise),
      createHistoryDraft: async (_profile, id) => {
        writes.push(id);
        return { conversationId: id, profileId: 'codex', model: { id: 'default' } };
      },
    });
    ui.render();
    await tick();
    ui.render();
    ui.menu().onCreateChat({});
    await tick();
    ui.render();
    assert.equal(ui.editor().runtimeStatus, 'error');
    ui.editor().onRetry();
    await tick();
    ui.render();
    assert.equal(ui.editor().runtimeStatus, 'loading');
    ui.editor().onClose();
    ui.render();
    assert.equal(ui.editor(), undefined);
    if (outcome === 'lookup failure') lookup.reject(Error('still offline'));
    else
      lookup.resolve([
        { profileId: 'codex', availability: 'ready' },
        ...(outcome === 'several ready runtimes'
          ? [{ profileId: 'second', availability: 'ready' }]
          : []),
      ]);
    await tick();
    ui.render();
    assert.deepEqual(writes, []);
    assert.deepEqual(ui.opened, []);
    assert.equal(ui.editor(), undefined);
  });
}

test('a cancelled lookup cannot finish or unlock a newer create operation', async (t) => {
  const oldLookup = deferred(),
    newLookup = deferred();
  let attempts = 0;
  const writes = [];
  const ui = sidebar(t, {
    sidechats: async () => workspace(),
    profiles: () => {
      attempts++;
      return attempts === 1
        ? Promise.reject(Error('offline'))
        : attempts === 2
          ? oldLookup.promise
          : newLookup.promise;
    },
    createHistoryDraft: async (_profile, id) => {
      writes.push(id);
      return { conversationId: id, profileId: 'codex', model: { id: 'default' } };
    },
  });
  ui.render();
  await tick();
  ui.render();
  ui.menu().onCreateChat({});
  await tick();
  ui.render();
  ui.editor().onRetry();
  await tick();
  ui.render();
  ui.editor().onClose();
  await tick();
  ui.render();
  ui.menu().onCreateChat({});
  await tick();
  ui.render();
  oldLookup.resolve([{ profileId: 'codex', availability: 'ready' }]);
  await tick();
  ui.render();
  assert.equal(ui.menu().disabled, true);
  assert.deepEqual(writes, []);
  newLookup.resolve([{ profileId: 'codex', availability: 'ready' }]);
  await tick();
  ui.render();
  assert.equal(writes.length, 1);
  assert.equal(ui.opened.length, 1);
  assert.equal(ui.opened[0].conversationId, writes[0]);
});

test('settling is silent and can be undone from the settled row', async (t) => {
  const ui = sidebar(t, { sidechats: async () => workspace('Example') });
  ui.render();
  await tick();
  ui.render();
  const settle = ui.action('settle');
  assert.equal(settle['data-ui-tooltip'], undefined);
  assert.equal(settle.title, undefined);
  settle.onClick();
  ui.render();
  assert.doesNotMatch(ui.text(), /FeedbackToast|settledToast/);
  const undo = ui.action('undo');
  assert.equal(undo['data-ui-tooltip'], 'desktop.sidechats.undo');
  undo.onClick();
  ui.render();
  assert.ok(ui.action('settle'));
  assert.equal(ui.action('undo'), undefined);
});

test('a dispatched worker appears live below Active without polling unrelated runs', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  let reads = 0;
  const list = workspace('Existing');
  const ui = sidebar(t, {
    sidechats: async () => {
      reads++;
      return { ...list, sessions: [...list.sessions] };
    },
  });
  ui.render();
  await tick();
  ui.render();
  assert.equal(ui.section('working'), undefined);
  ui.invalidate('main');
  ui.invalidate('main');
  t.mock.timers.tick(1000);
  await tick();
  assert.equal(reads, 2);
  ui.invalidate('main');
  t.mock.timers.tick(4000);
  await tick();
  assert.equal(reads, 2);
  const base = list.sessions[0];
  list.sessions.push(
    { ...base, conversationId: 'worker', title: 'Worker', status: 'running', sourceLabel: 'Codex' },
    { ...base, conversationId: 'old', title: 'Old', createdAt: '2001-01-01' },
    { ...base, conversationId: 'cli', title: 'CLI', external: true },
  );
  ui.invalidate('main', 'worker');
  t.mock.timers.tick(1000);
  await tick();
  ui.render();
  assert.equal(reads, 3);
  assert.match(ui.text(), /Existing.*sidechats.working.*Worker.*sidechats.settled/);
  assert.match(JSON.stringify(ui.row('Worker')), /Codex/);
  assert.equal(ui.section('externalCli'), undefined);
  assert.ok(ui.row('Old'));
  assert.equal(ui.row('CLI'), undefined);
  ui.section('working').onClick();
  ui.render();
  assert.equal(ui.section('working')['aria-expanded'], false);
  assert.equal(ui.row('Worker'), undefined);
  ui.section('settled').onClick();
  ui.render();
  assert.equal(ui.row('Old'), undefined);
  assert.equal(ui.row('CLI'), undefined);
  ui.invalidate('worker');
  ui.render({ visible: false });
  t.mock.timers.tick(4000);
  await tick();
  assert.equal(reads, 3);
});

test('each run returns to Active until successfully opened, even on an old chat', async (t) => {
  const list = workspace('Recent');
  let status = 'running';
  let offline = false;
  const ui = sidebar(t, {
    sidechats: async () => ({
      ...list,
      sessions: [
        ...list.sessions,
        {
          ...list.sessions[0],
          title: 'Worker',
          conversationId: 'worker',
          status,
          createdAt: '2001-01-01',
        },
      ],
    }),
    get: async (id) => {
      if (offline) throw new Error('offline');
      return { conversationId: id, messages: [] };
    },
  });
  const refresh = async (next) => {
    status = next;
    ui.changed();
    await tick();
    ui.render();
  };
  const open = async () => {
    ui.row('Worker').onClick();
    await tick();
    ui.render();
  };
  ui.render();
  await tick();
  ui.render();
  for (const outcome of ['review', 'attention', 'done']) {
    assert.ok(ui.section('working'));
    await refresh(outcome);
    assert.equal(ui.section('working'), undefined);
    const badge = outcome === 'attention' ? /sidechats.attention/ : /sidechats.done/;
    assert.match(ui.text(), /Worker.*Recent/);
    assert.match(JSON.stringify(ui.row('Worker')), badge);
    await refresh(outcome === 'review' ? 'done' : outcome);
    offline = true;
    await open();
    assert.match(JSON.stringify(ui.row('Worker')), badge);
    offline = false;
    await open();
    await refresh(status);
    assert.doesNotMatch(ui.text(), badge);
    await refresh('running');
  }
  assert.equal(ui.opened.length, 3);
});

test('change events during a list request coalesce into a fresh trailing read', async (t) => {
  const responses = [deferred(), deferred(), deferred()];
  let calls = 0;
  const ui = sidebar(t, { sidechats: () => responses[calls++].promise });
  ui.render();
  await tick();
  ui.changed();
  ui.changed();
  ui.changed();
  assert.equal(calls, 1);
  responses[0].resolve(workspace('old title'));
  await tick();
  ui.render();
  assert.equal(calls, 2);
  ui.changed();
  ui.changed();
  responses[1].resolve(workspace('intermediate title'));
  await tick();
  ui.render();
  assert.equal(calls, 3);
  responses[2].resolve(workspace('latest title'));
  await tick();
  ui.render();
  assert.match(ui.text(), /latest title/);
  assert.doesNotMatch(ui.text(), /old title|intermediate title/);
  assert.equal(calls, 3);
});

test('a local folder write cannot discard the final worker update', async (t) => {
  const list = workspace('Worker');
  list.sessions[0].status = 'running';
  const stale = deferred();
  let calls = 0;
  const ui = sidebar(t, {
    sidechats: async () => {
      calls++;
      if (calls === 1) return list;
      if (calls === 2) return stale.promise;
      return {
        ...list,
        folders: [{ id: 'folder', name: 'New folder', parentId: null }],
        sessions: [{ ...list.sessions[0], status: 'review' }],
      };
    },
    manageSidechats: async () => {},
  });
  ui.render();
  await tick();
  ui.render();
  ui.menu().onCreateFolder({});
  ui.render();
  ui.changed();
  await tick();
  await ui.editor().manage({ action: 'folder-create', folderId: 'folder', name: 'New folder' });
  stale.resolve(list);
  await tick();
  ui.render();
  assert.equal(calls, 3);
  assert.ok(ui.row('Worker'));
  assert.equal(ui.section('working'), undefined);
  assert.match(ui.text(), /sidechats.done/);
  assert.ok(ui.projects().some((project) => project.name === 'New folder'));
});

test('hiding the sidebar discards queued refreshes and late list results', async (t) => {
  const oldResponse = deferred();
  let calls = 0;
  const ui = sidebar(t, {
    sidechats: () => {
      calls++;
      return oldResponse.promise;
    },
  });
  ui.render();
  await tick();
  ui.changed();
  ui.render({ visible: false });
  oldResponse.resolve(workspace('stale hidden title'));
  await tick();
  ui.render();
  assert.equal(calls, 1);
  assert.doesNotMatch(ui.text(), /stale hidden title/);
});

test('closing after a draft write starts keeps creation locked until the response', async (t) => {
  const lookup = deferred(),
    write = deferred();
  let attempts = 0,
    writes = 0;
  const ui = sidebar(t, {
    sidechats: async () => workspace(),
    profiles: () => (++attempts === 1 ? Promise.reject(Error('offline')) : lookup.promise),
    createHistoryDraft: () => {
      writes++;
      return write.promise;
    },
  });
  ui.render();
  await tick();
  ui.render();
  ui.menu().onCreateChat({});
  await tick();
  ui.render();
  ui.editor().onRetry();
  await tick();
  lookup.resolve([{ profileId: 'codex', availability: 'ready' }]);
  await tick();
  ui.render();
  assert.equal(writes, 1);
  ui.editor().onClose();
  await tick();
  ui.render();
  assert.equal(ui.menu().disabled, true);
  ui.menu().onCreateChat({});
  await tick();
  assert.equal(writes, 1);
  write.resolve({ conversationId: 'saved', profileId: 'codex', model: { id: 'default' } });
  await tick();
  ui.render();
  assert.equal(ui.menu().disabled, false);
  assert.deepEqual(ui.opened, []);
  assert.equal(ui.editor(), undefined);
});

for (const closeBeforeFailure of [true, false]) {
  for (const committed of [true, false]) {
    test(
      'unknown draft survives closing ' +
        (closeBeforeFailure ? 'before' : 'after') +
        ' failure, with the write ' +
        (committed ? 'committed' : 'not committed'),
      async (t) => {
        const write = deferred(),
          recovery = deferred();
        const writes = [],
          drafts = new Map();
        let attempts = 0;
        const ui = sidebar(t, {
          // A successful list read need not contain the pending draft.
          sidechats: async () => workspace(),
          profiles: async () => {
            if (++attempts === 1) throw Error('offline');
            return [{ profileId: attempts === 2 ? 'codex' : 'changed', availability: 'ready' }];
          },
          createHistoryDraft: (profileId, id) => {
            writes.push({ profileId, id });
            const draft = drafts.get(id) ?? {
              conversationId: 'server-' + id,
              profileId,
              model: { id: 'default' },
            };
            if (writes.length === 1) {
              if (committed) drafts.set(id, draft);
              return write.promise;
            }
            if (writes.length === 2) return Promise.reject(Error('still offline'));
            drafts.set(id, draft);
            return recovery.promise.then(() => draft);
          },
        });
        ui.render();
        await tick();
        ui.render();
        ui.menu().onCreateChat({});
        await tick();
        ui.render();
        const originalId = ui.editor().edit.id;
        ui.editor().onRetry();
        await tick();
        ui.render();
        assert.deepEqual(writes, [{ profileId: 'codex', id: originalId }]);
        if (closeBeforeFailure) ui.editor().onClose();
        write.reject(Error('response lost'));
        await tick();
        ui.render();
        if (!closeBeforeFailure) {
          assert.equal(ui.editor().edit.unconfirmed, true);
          ui.editor().onClose();
        }
        await tick();
        ui.render();
        assert.equal(ui.editor(), undefined);
        assert.deepEqual(ui.opened, []);
        ui.menu().onCreateChat({});
        await tick();
        ui.render();
        assert.equal(ui.editor().edit.id, originalId);
        assert.equal(ui.editor().edit.unconfirmed, true);
        assert.deepEqual(writes, Array(2).fill({ profileId: 'codex', id: originalId }));
        ui.editor().onRetry();
        ui.editor().onRetry();
        await tick();
        ui.render();
        assert.equal(ui.menu().disabled, true);
        assert.deepEqual(writes, Array(3).fill({ profileId: 'codex', id: originalId }));
        recovery.resolve();
        await tick();
        ui.render();
        assert.equal(ui.editor(), undefined);
        assert.equal(ui.menu().disabled, false);
        assert.equal(drafts.size, 1);
        assert.equal(ui.opened.length, 1);
        assert.equal(ui.opened[0].conversationId, 'server-' + originalId);
        assert.equal(attempts, 2, 'recovery must retain the original profile');
      },
    );
  }
}

test('opening a review row fetches only the missing question page and clears the badge', async (t) => {
  const plan = workspace('Unread');
  plan.sessions[0].status = 'review';
  const requests = [];
  const opened = [];
  const ui = sidebar(t, {
    sidechats: async () => plan,
    get: async (conversationId, limit, cursor) => {
      requests.push({ conversationId, limit, cursor });
      return {
        conversationId,
        turnMessageId: 'question',
        hasEarlier: true,
        messageWindow: { firstSeq: 201, lastSeq: 201 },
        messages: cursor.beforeSeq
          ? [{ id: 'question', role: 'user', text: 'Why?' }]
          : [{ id: 'reply', role: 'assistant', text: 'Because' }],
      };
    },
  });
  ui.render({ onOpen: (chat, anchor) => opened.push([chat.messages.map((m) => m.id), anchor]) });
  await tick();
  ui.render();
  assert.match(ui.text(), /desktop.sidechats.done/);
  ui.row('Unread').onClick();
  await tick();
  ui.render();
  assert.deepEqual(requests, [
    { conversationId: 'existing', limit: 200, cursor: { paged: true } },
    { conversationId: 'existing', limit: 200, cursor: { paged: true, beforeSeq: 201 } },
  ]);
  assert.deepEqual(opened, [[['question', 'reply'], 'question']]);
  assert.doesNotMatch(ui.text(), /desktop.sidechats.done/);
});
