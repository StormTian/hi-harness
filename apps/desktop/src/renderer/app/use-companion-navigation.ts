import { useCallback, useEffect, useLayoutEffect, useState } from 'react';
import { flushSync } from 'react-dom';
import { desktopIdentity } from '../host/account-client.js';
import { companionContextBridge, desktopBridge, windowsRequest } from '../host/desktop-bridge.js';
import type { AttentionNavigation } from '../pages/chat/chat.js';
import type { NavigationIntentGuard } from '../pages/chat/conversation-search.js';

type Delivery = { identity: string; deliveryId: string };
type Destination = 'conversation' | 'other';

// Both portals and in-chat overlays can cover a target. Removing an already
// open dialog does not generate an "open" attribute change.
const modal = 'dialog[open], [role="dialog"][aria-modal="true"]';
function containsModal(node: Node) {
  if (node.nodeType !== 1) return false;
  const element = node as Element;
  return element.matches(modal) || Boolean(element.querySelector(modal));
}

function useDialogOpen() {
  const [open, setOpen] = useState(false);
  useLayoutEffect(() => {
    const update = () =>
      setOpen(
        Array.from(document.querySelectorAll(modal)).some((dialog) => !dialog.closest('[hidden]')),
      );
    const observer = new window.MutationObserver((changes) => {
      // Avoid a document scan on every streamed text update.
      if (
        changes.some(
          (change) =>
            change.type === 'attributes' ||
            Array.from(change.addedNodes).some(containsModal) ||
            Array.from(change.removedNodes).some(containsModal),
        )
      )
        update();
    });
    observer.observe(document.body, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeFilter: ['open', 'aria-modal', 'role', 'hidden'],
    });
    update();
    return () => observer.disconnect();
  }, []);
  return open;
}

// A ready reply follows delivery of any queued navigation. Never time out
// into an assumed default chat. Both hosts accept repeated ready requests.
export function connectCompanionPage(ready: () => void) {
  let timer: ReturnType<typeof setTimeout>;
  let attempt: AbortController;
  let delay = 250;
  function connect() {
    const controller = new AbortController();
    attempt = controller;
    const retry = () => {
      if (controller.signal.aborted) return;
      controller.abort();
      clearTimeout(timer);
      timer = setTimeout(connect, delay);
      delay = Math.min(delay * 2, 5000);
    };
    timer = setTimeout(retry, 5000);
    const request = async () => {
      const native = desktopBridge();
      if (native)
        await native.postMessage({ method: 'companionReady', identity: desktopIdentity() });
      else await windowsRequest('petLinkReady', undefined, controller.signal);
    };
    void request().then(() => {
      if (controller.signal.aborted) return;
      clearTimeout(timer);
      ready();
    }, retry);
  }
  connect();
  return () => {
    clearTimeout(timer);
    attempt.abort();
  };
}

// A reminder can require a lookup before the destination chat is mounted.
// Keep the old view from reporting reads during that gap, including on failure.
export function useCompanionNavigation(covered: boolean, guard: NavigationIntentGuard) {
  const dialogOpen = useDialogOpen();
  // Selecting the chat and focusing the exact reminder are separate commits.
  // A settings overlay can interrupt a lookup but must preserve deferred focus.
  const [attention, focusAttention] = useState<AttentionNavigation>();
  const clearAttention = useCallback((target: AttentionNavigation) => {
    focusAttention((current) => (current === target ? undefined : current));
  }, []);
  const [petPanelOpen, setPetPanelOpen] = useState(false);
  useEffect(() => {
    const changed = (event: Event) => {
      flushSync(() => setPetPanelOpen((event as CustomEvent<boolean>).detail));
    };
    window.addEventListener('hh-pet-panel', changed);
    return () => window.removeEventListener('hh-pet-panel', changed);
  }, []);
  const [navigation, setNavigation] = useState<{ delivery: Delivery; destination?: Destination }>();
  // Visibility reports outlive the navigation acknowledgement. Keep the
  // document's current ID even after closing a native settings overlay.
  const [companionDeliveryId, setCompanionDeliveryId] = useState<string>();

  function beginNavigation(target: { identity: string; deliveryId?: string }) {
    // A sidebar selection supersedes this request as soon as its lookup starts.
    const request = guard.beginLookup(() => settle('other'));
    const { identity, deliveryId } = target;
    if (deliveryId) {
      const delivery = { identity, deliveryId };
      // Dispose scheduled visibility receipts before either web view handles focus.
      flushSync(() => {
        setCompanionDeliveryId(deliveryId);
        setNavigation({ delivery });
      });
    }
    const current = () => guard.isCurrent(request) && identity === desktopIdentity();
    return {
      current,
      fail(terminal: boolean) {
        if (!current()) return false;
        guard.endLookup(request);
        // A deferred redirect can take ownership as soon as the lookup ends.
        if (!current()) return false;
        if (terminal) settle('other');
        return true;
      },
    };
  }

  function openSettings(deliveryId: string | undefined, navigate: () => void) {
    flushSync(() => {
      // A cold-start app link can arrive before the Windows account is ready.
      if (deliveryId) setCompanionDeliveryId(deliveryId);
      navigate();
    });
  }

  function finishNavigation(destination: Destination | 'settings') {
    guard.advance();
    if (destination !== 'settings') focusAttention(undefined);
    settle(destination === 'settings' ? 'other' : destination);
  }

  // Superseding a lookup consumes its delivery, including when the new
  // selection fails. Only a committed conversation resumes reads.
  function settle(destination: Destination) {
    setNavigation((current) =>
      !current || current.destination === 'conversation' || current.destination === destination
        ? current
        : { ...current, destination },
    );
  }

  useEffect(
    () => () => {
      guard.advance();
    },
    [guard],
  );
  const handled = navigation?.destination && navigation.delivery;
  useEffect(() => {
    if (!handled || handled.identity !== desktopIdentity()) return;
    void companionContextBridge()
      ?.postMessage({ method: 'companionNavigationHandled', ...handled })
      .catch(() => {});
  }, [handled]);

  return {
    beginNavigation,
    attention,
    focusAttention,
    clearAttention,
    openSettings,
    finishNavigation,
    readsPaused:
      covered ||
      dialogOpen ||
      petPanelOpen ||
      Boolean(navigation && navigation.destination !== 'conversation'),
    companionDeliveryId,
  };
}
