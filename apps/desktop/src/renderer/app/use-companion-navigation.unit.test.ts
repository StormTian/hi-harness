import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { parseHTML } from 'linkedom';
import { act, createElement } from 'react';
import { rememberIdentity } from '../host/account-client.js';
import { createNavigationIntentGuard } from '../pages/chat/conversation-search.js';
import { connectCompanionPage, useCompanionNavigation } from './use-companion-navigation.js';

for (const platform of ['Windows', 'macOS'] as const) {
  test(
    platform +
      ' focus cannot read the old chat during a delayed, failed or superseded pet navigation',
    async (t) => checkNavigation(t, await setupNavigation(t, platform)),
  );
  test(
    platform + ' the latest manual or pet selection wins regardless of lookup order',
    async (t) => checkLookupOrder(t, await setupNavigation(t, platform)),
  );
  test(
    platform + ' waits for the last covering overlay before reading a same-chat reminder',
    async (t) => {
      const fixture = await setupNavigation(t, platform);
      const { window, renderChat, reads, begin } = fixture;
      await act(() => renderChat('A'));
      const layer = document.createElement('div');
      layer.innerHTML = '<div role="dialog" aria-modal="true"><input value="draft"></div>';
      await act(async () => {
        document.body.append(layer);
      });
      await act(() => {
        begin('same-chat');
      });
      const target = { kind: 'result', conversationId: 'A', messageId: 'A-unread' } as const;
      await act(() => {
        fixture.navigation.finishNavigation('conversation');
        fixture.navigation.focusAttention(target);
      });
      await act(() =>
        fixture.navigation.openSettings('settings', () => {
          fixture.navigation.finishNavigation('settings');
          fixture.renderSettings(true, 'A');
        }),
      );
      const tools = document.createElement('dialog');
      tools.setAttribute('open', '');
      const settings = document.createElement('dialog');
      await act(async () => {
        document.body.append(tools, settings);
        settings.setAttribute('open', '');
      });
      await act(async () => {
        settings.removeAttribute('open');
        fixture.renderSettings(false, 'A');
      });
      await act(async () => {
        tools.remove();
      });
      window.dispatchEvent(new Event('focus'));
      t.mock.timers.tick(500);
      assert.equal(fixture.navigation.readsPaused, true);
      assert.equal(layer.querySelector('input')?.value, 'draft');
      assert.deepEqual(reads, []);
      await act(async () => {
        layer.remove();
      });
      assert.equal(fixture.navigation.readsPaused, false);
      assert.equal(fixture.navigation.companionDeliveryId, 'settings');
      assert.equal(fixture.navigation.attention, target);
      await act(() => fixture.navigation.clearAttention({ ...target }));
      t.mock.timers.tick(500);
      assert.deepEqual(reads, []);
      await act(() => fixture.navigation.clearAttention(target));
      t.mock.timers.tick(150);
      assert.deepEqual(reads, [
        ['/v1/notifications/read', { conversationId: 'A', messageIds: ['A-unread'] }],
      ]);
    },
  );
  test(platform + ' separates a failed lookup from its retry and archive fallback', async (t) => {
    const fixture = await setupNavigation(t, platform);
    const { guard, renderChat, acknowledgements, reads } = fixture;
    await act(() => renderChat('A'));
    const selection = guard.capture();
    let first!: ReturnType<typeof fixture.navigation.beginNavigation>;
    let second!: typeof first;
    await act(() => {
      first = fixture.navigation.beginNavigation({ identity: 'account', deliveryId: 'retry' });
    });
    await act(() => {
      assert.equal(first.fail(false), true);
    });
    assert.deepEqual(acknowledgements, []);
    assert.equal(fixture.navigation.readsPaused, true);
    await act(() => {
      second = fixture.navigation.beginNavigation({ identity: 'account', deliveryId: 'next' });
    });
    const main = () => {
      fixture.navigation.finishNavigation('conversation');
      renderChat('main');
    };
    await act(() => {
      guard.redirectWhenIdle(selection, main);
      assert.equal(first.fail(true), false);
    });
    t.mock.timers.tick(500);
    assert.equal(second.current(), true);
    assert.deepEqual(reads, []);
    assert.deepEqual(acknowledgements, []);
    await act(() => {
      assert.equal(second.fail(false), false);
    });
    t.mock.timers.tick(150);
    assert.deepEqual(acknowledgements, ['next']);
    assert.deepEqual(reads, [
      ['/v1/notifications/read', { conversationId: 'main', messageIds: ['main-unread'] }],
    ]);
  });
  test(platform + ' discards a superseded reminder even if the sidebar lookup fails', async (t) => {
    const fixture = await setupNavigation(t, platform);
    await act(() => fixture.renderChat('A'));
    let current!: () => boolean;
    await act(() => {
      current = fixture.begin('B');
    });
    await act(() => {
      fixture.guard.advance();
    });
    assert.equal(current(), false);
    assert.deepEqual(fixture.acknowledgements, ['B']);
    t.mock.timers.tick(500);
    assert.deepEqual(fixture.reads, []);
    assert.equal(fixture.navigation.readsPaused, true);
    await act(() => {
      fixture.begin('C');
    });
    await act(() => {
      fixture.navigation.finishNavigation('conversation');
      fixture.renderChat('C');
    });
    t.mock.timers.tick(150);
    assert.deepEqual(fixture.acknowledgements, ['B', 'C']);
    assert.deepEqual(fixture.reads, [
      ['/v1/notifications/read', { conversationId: 'C', messageIds: ['C-unread'] }],
    ]);
  });
  test(
    platform + ' retries a rejected or lost ready reply and ignores late replies after teardown',
    async (t) => {
      const { window } = await setupNavigation(t, platform);
      let calls = 0,
        ready = 0;
      const replies: (() => void)[] = [];
      if (platform === 'Windows') {
        const host = window.chrome!.webview!;
        host.postMessage = (message: unknown) => {
          const { action, id } = message as { action: string; id: string };
          assert.equal(action, 'petLinkReady');
          if (++calls === 1) throw new Error('unavailable');
          replies.push(() =>
            host.dispatchEvent(Object.assign(new Event('message'), { data: { id, value: null } })),
          );
        };
      } else {
        window.webkit!.messageHandlers!.hh!.postMessage = async (message) => {
          assert.deepEqual(message, { method: 'companionReady', identity: 'account' });
          if (++calls === 1) throw new Error('unavailable');
          return new Promise<void>((resolve) => replies.push(resolve));
        };
      }
      const stop = connectCompanionPage(() => ready++);
      await act(async () => {});
      t.mock.timers.tick(250);
      assert.equal(calls, 2);
      t.mock.timers.tick(5000);
      t.mock.timers.tick(500);
      assert.equal(calls, 3);
      await act(async () => {
        replies[0]!();
      });
      assert.equal(ready, 0);
      await act(async () => {
        replies[1]!();
      });
      assert.equal(ready, 1);
      stop();
      const dispose = connectCompanionPage(() => ready++);
      dispose();
      await act(async () => {
        replies[2]!();
      });
      t.mock.timers.tick(10000);
      assert.equal(calls, 4);
      assert.equal(ready, 1);
    },
  );
}

test('a sidechat editor covering the destination blocks reads until the last dialog closes', async (t) => {
  const fixture = await setupNavigation(t, 'Windows');
  const { renderChat, window, reads, begin } = fixture;
  await act(() => renderChat('old'));
  const editor = document.createElement('dialog');
  const confirm = document.createElement('dialog');
  document.body.append(editor, confirm);
  await act(async () => {
    editor.setAttribute('open', '');
    confirm.setAttribute('open', '');
  });
  await act(() => {
    begin('new');
  });
  await act(() => {
    fixture.navigation.finishNavigation('conversation');
    renderChat('new');
  });
  await act(async () => {
    confirm.removeAttribute('open');
  });
  window.dispatchEvent(new Event('focus'));
  t.mock.timers.tick(500);
  assert.equal(fixture.navigation.readsPaused, true);
  assert.deepEqual(reads, []);
  await act(async () => {
    editor.removeAttribute('open');
    editor.remove();
  });
  t.mock.timers.tick(150);
  assert.deepEqual(reads, [
    ['/v1/notifications/read', { conversationId: 'new', messageIds: ['new-unread'] }],
  ]);
});

test('unmounting open Developer Tools after closing Settings resumes only the visible chat', async (t) => {
  const fixture = await setupNavigation(t, 'Windows');
  await act(() => fixture.renderChat('A'));
  const portal = document.createElement('div');
  portal.innerHTML = '<dialog open></dialog>';
  await act(async () => {
    document.body.append(portal);
  });
  assert.equal(fixture.navigation.readsPaused, true);
  await act(() => fixture.renderSettings(true, 'A'));
  await act(() => fixture.renderSettings(false, 'A'));
  t.mock.timers.tick(500);
  assert.deepEqual(fixture.reads, []);
  await act(async () => {
    portal.remove();
  });
  t.mock.timers.tick(150);
  assert.deepEqual(fixture.reads, [
    ['/v1/notifications/read', { conversationId: 'A', messageIds: ['A-unread'] }],
  ]);
});

test('a Windows pet popup takes priority over a still-focused WebView2', async (t) => {
  const fixture = await setupNavigation(t, 'Windows');
  const { renderChat, window, reads, begin } = fixture;
  const panel = (open: boolean) =>
    act(() => {
      window.dispatchEvent(new window.CustomEvent('hh-pet-panel', { detail: open }));
    });
  await act(() => renderChat('previous'));
  await panel(true);
  window.dispatchEvent(new Event('focus'));
  t.mock.timers.tick(500);
  assert.deepEqual(reads, []);
  await panel(false);
  t.mock.timers.tick(150);
  assert.equal(reads.splice(0).length, 1);

  await panel(true);
  await act(() => renderChat('behind'));
  await act(() => {
    begin('next');
  });
  await panel(false);
  t.mock.timers.tick(500);
  assert.deepEqual(reads, []);
  await act(() => {
    fixture.navigation.finishNavigation('conversation');
    renderChat('target');
  });
  t.mock.timers.tick(150);
  assert.deepEqual(reads, [
    ['/v1/notifications/read', { conversationId: 'target', messageIds: ['target-unread'] }],
  ]);
});

async function setupNavigation(t: TestContext, platform: 'Windows' | 'macOS') {
  const windows = platform === 'Windows';
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { window, document } = parseHTML('<html><body></body></html>');
  Object.assign(globalThis, {
    window,
    document,
    Event: window.Event,
    IS_REACT_ACT_ENVIRONMENT: true,
  });
  Object.assign(document, { visibilityState: 'visible', hasFocus: () => true });
  rememberIdentity({ session: null, revision: 'account' });
  const reads: unknown[] = [];
  const acknowledgements: string[] = [];
  const native = {
    async postMessage(message: {
      method: string;
      path: string;
      body: unknown;
      deliveryId: string;
    }) {
      if (message.method === 'chatRequest') reads.push([message.path, message.body]);
      if (message.method === 'companionNavigationHandled')
        acknowledgements.push(message.deliveryId);
      return { ok: true };
    },
  };
  Object.assign(window, {
    __hhWindowsHost: windows,
    webkit: windows ? undefined : { messageHandlers: { hh: native } },
    chrome: {
      webview: Object.assign(document.createElement('div'), {
        postMessage({ action, id, value }: { action: string; id: string; value: string }) {
          assert.equal(action, 'companionContext');
          void native.postMessage(JSON.parse(value));
          window.chrome!.webview!.dispatchEvent(
            Object.assign(new Event('message'), { data: { id, value: null } }),
          );
        },
      }),
    },
    IntersectionObserver: class {
      constructor(private notify: (entries: unknown[]) => void) {}
      observe(target: HTMLElement) {
        this.notify([{ target, isIntersecting: true, intersectionRect: { height: 20 } }]);
      }
      unobserve() {}
      disconnect() {}
    },
  });
  t.mock.method(globalThis, 'fetch', async (url: string, options: RequestInit) => {
    assert.equal(url, '/hh-api/v1/notifications/read');
    reads.push([url.slice('/hh-api'.length), JSON.parse(String(options.body))]);
    return Response.json({ ok: true });
  });
  const { useVisibleReceipts } = await import('../host/use-visible-receipts.js');
  const { createRoot } = await import('react-dom/client');
  const root = createRoot(document.body);
  t.after(() => act(() => root.unmount()));
  const guard = createNavigationIntentGuard();
  let navigation!: ReturnType<typeof useCompanionNavigation>;
  function Chat({
    conversationId,
    settingsOpen = false,
  }: {
    conversationId: string;
    settingsOpen?: boolean;
  }) {
    navigation = useCompanionNavigation(settingsOpen, guard);
    const ref = useVisibleReceipts('account', !navigation.readsPaused && !navigation.attention, {
      kind: 'speak',
      conversationId,
    });
    return createElement('div', {
      key: conversationId,
      ref,
      'data-chat-message': conversationId + '-unread',
    });
  }
  function begin(deliveryId: string) {
    return navigation.beginNavigation({ identity: 'account', deliveryId }).current;
  }
  const renderChat = (conversationId: string) =>
    root.render(createElement(Chat, { conversationId }));
  return {
    windows,
    reads,
    acknowledgements,
    guard,
    window,
    begin,
    renderChat,
    renderSettings: (settingsOpen: boolean, conversationId = 'covered') =>
      root.render(createElement(Chat, { conversationId, settingsOpen })),
    get navigation() {
      return navigation;
    },
  };
}
type Fixture = Awaited<ReturnType<typeof setupNavigation>>;

async function checkLookupOrder(t: TestContext, fixture: Fixture) {
  const { reads, acknowledgements, guard, window, begin, renderChat } = fixture;
  const selected: string[] = [];
  function select(id: string) {
    selected.push(id);
    fixture.navigation.finishNavigation('conversation');
    renderChat(id);
  }
  const lookup = () => {
    let resolve!: (id: string) => void;
    let reject!: (error: Error) => void;
    const promise = new Promise<string>((ok, fail) => {
      resolve = ok;
      reject = fail;
    });
    return { promise, resolve, reject };
  };
  for (const order of ['pet-first', 'manual-first', 'pet-failed'] as const) {
    const previous = 'A-' + order;
    const target = 'B-' + order;
    await act(() => renderChat(previous));
    const pet = lookup();
    const manual = lookup();
    let current!: () => boolean;
    await act(() => {
      current = begin(order);
    });
    const result = pet.promise.then(
      (id) => {
        if (current()) select(id);
      },
      () => {
        if (current()) fixture.navigation.finishNavigation('other');
      },
    );
    // The sidebar advances the same guard before it starts an uncached lookup.
    let opening!: Promise<boolean>;
    await act(() => {
      opening = guard.openLatest(() => manual.promise, select);
    });
    const finishManual = () =>
      act(async () => {
        manual.resolve(target);
        assert.equal(await opening, true);
      });
    if (order === 'manual-first') await finishManual();
    await act(async () => {
      if (order === 'pet-failed') pet.reject(new Error('not_found'));
      else pet.resolve(previous);
      await result;
    });
    if (order !== 'manual-first') {
      window.dispatchEvent(new Event('focus'));
      t.mock.timers.tick(500);
      assert.equal(fixture.navigation.readsPaused, true);
      assert.deepEqual(acknowledgements, [order]);
      assert.deepEqual(reads, []);
      await finishManual();
    }
    t.mock.timers.tick(150);
    assert.deepEqual(selected.splice(0), [target]);
    assert.deepEqual(reads.splice(0), [
      ['/v1/notifications/read', { conversationId: target, messageIds: [target + '-unread'] }],
    ]);
    assert.deepEqual(acknowledgements.splice(0), [order]);
    assert.equal(fixture.navigation.companionDeliveryId, order);
  }
  // Returning via Sessions restores the previous target without a new lookup.
  // It supersedes a reminder both from another page and after leaving chat.
  for (const leave of [false, true]) {
    const id = leave ? 'via-todo' : 'via-sessions';
    const previous = 'restored-' + id;
    await act(() => renderChat(previous));
    let pending!: () => boolean;
    await act(() => {
      pending = begin(id);
    });
    if (leave) await act(() => fixture.navigation.finishNavigation('other'));
    t.mock.timers.tick(200);
    assert.deepEqual(reads, []);
    await act(() => select(previous));
    assert.equal(pending(), false);
    t.mock.timers.tick(150);
    assert.deepEqual(reads.splice(0), [
      ['/v1/notifications/read', { conversationId: previous, messageIds: [previous + '-unread'] }],
    ]);
    assert.deepEqual(acknowledgements.splice(0), [id]);
    assert.deepEqual(selected.splice(0), [previous]);
  }
  let superseded!: () => boolean;
  await act(() => {
    superseded = begin('before-search');
  });
  const search = lookup();
  let failedSearch!: Promise<boolean>;
  await act(() => {
    failedSearch = guard.openLatest(() => search.promise, select);
  });
  await act(async () => {
    search.reject(new Error('offline'));
    await assert.rejects(failedSearch, /offline/);
    fixture.navigation.finishNavigation('other');
  });
  assert.equal(superseded(), false);
  assert.equal(fixture.navigation.readsPaused, true);
  assert.deepEqual(acknowledgements.splice(0), ['before-search']);
  const manual = lookup();
  const opening = guard.openLatest(() => manual.promise, select);
  await act(() => {
    const latest = begin('last-pet');
    assert.equal(latest(), true);
    select('newer-pet');
  });
  manual.resolve('obsolete-manual');
  assert.equal(await opening, false);
  assert.deepEqual(selected, ['newer-pet']);
}

async function checkNavigation(t: TestContext, fixture: Fixture) {
  const { reads, acknowledgements, window, begin, renderChat, renderSettings } = fixture;
  // Manage Pets can open over an existing chat without a pending conversation lookup.
  await act(() => renderSettings(false));
  const settingsId = 'pet-settings';
  await act(() =>
    fixture.navigation.openSettings(settingsId, () => {
      fixture.navigation.finishNavigation('settings');
      renderSettings(true);
    }),
  );
  assert.equal(fixture.navigation.companionDeliveryId, settingsId);
  window.dispatchEvent(new Event('focus'));
  t.mock.timers.tick(500);
  assert.equal(fixture.navigation.readsPaused, true);
  assert.deepEqual(reads, []);
  await act(() => renderSettings(false));
  assert.equal(fixture.navigation.companionDeliveryId, settingsId);
  t.mock.timers.tick(150);
  assert.deepEqual(reads.splice(0), [
    ['/v1/notifications/read', { conversationId: 'covered', messageIds: ['covered-unread'] }],
  ]);

  await act(() => renderChat('A'));
  // A has a pending debounce. B's lookup fails and the original chat stays mounted.
  let first!: () => boolean;
  await act(() => {
    first = begin('first');
  });
  window.dispatchEvent(new Event('focus'));
  t.mock.timers.tick(250);
  assert.equal(first(), true);
  assert.deepEqual(reads, []);
  // Opening settings cancels the lookup. The covered chat must not be
  // reactivated, even when the overlay closes and the window gets focus.
  await act(() => fixture.navigation.finishNavigation('other'));
  assert.equal(first(), false);
  assert.equal(fixture.navigation.readsPaused, true);
  window.dispatchEvent(new Event('focus'));
  t.mock.timers.tick(500);
  assert.deepEqual(reads, []);
  let retry!: () => boolean;
  await act(() => {
    retry = begin('retry');
  });
  assert.equal(first(), false);
  window.dispatchEvent(new Event('focus'));
  t.mock.timers.tick(5000);
  assert.deepEqual(reads, []);
  assert.equal(retry(), true);
  await act(() => {
    fixture.navigation.finishNavigation('conversation');
    renderChat('B');
  });
  assert.equal(fixture.navigation.companionDeliveryId, 'retry');
  assert.deepEqual(acknowledgements, ['first', 'retry']);
  t.mock.timers.tick(150);
  assert.deepEqual(reads, [
    ['/v1/notifications/read', { conversationId: 'B', messageIds: ['B-unread'] }],
  ]);

  // A failed request must not lock out a later manual parent-chat selection
  // or the switch back to Main Chat after archiving a side chat.
  for (const id of ['parent', 'main']) {
    const deliveryId = 'failed-' + id;
    let failed!: () => boolean;
    await act(() => {
      failed = begin(deliveryId);
    });
    t.mock.timers.tick(500);
    if (id === 'parent') {
      await act(() => fixture.navigation.finishNavigation('other'));
      assert.equal(fixture.navigation.readsPaused, true);
      t.mock.timers.tick(500);
    }
    await act(() => {
      fixture.navigation.finishNavigation('conversation');
      renderChat(id);
    });
    assert.equal(failed(), false);
    assert.equal(fixture.navigation.readsPaused, false);
    assert.equal(fixture.navigation.companionDeliveryId, deliveryId);
    t.mock.timers.tick(150);
    assert.deepEqual(reads.at(-1), [
      '/v1/notifications/read',
      { conversationId: id, messageIds: [id + '-unread'] },
    ]);
  }
  // A delayed report from the previous navigation cannot share the new
  // settings token, including after a conversation was already confirmed.
  await act(() =>
    fixture.navigation.openSettings('settings-after-main', () => {
      fixture.navigation.finishNavigation('settings');
      renderSettings(true, 'main');
    }),
  );
  assert.equal(fixture.navigation.companionDeliveryId, 'settings-after-main');
  assert.equal(fixture.navigation.readsPaused, true);
  assert.equal(reads.length, 3);
  assert.deepEqual(acknowledgements, ['first', 'retry', 'failed-parent', 'failed-main']);
}
