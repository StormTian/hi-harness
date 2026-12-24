import { FeedbackToast } from '../../ui/result-toast.js';
import { createPortal } from 'react-dom';
import { createRoot } from 'react-dom/client';
import { UiSelect } from '../../ui/ui-select.js';
import { UiSwitch } from '../../ui/ui-switch.js';
import { desktopBridge } from '../../host/desktop-bridge.js';
import { Tabs } from '@heroui/react/tabs';
import { desktopLanguage, t } from '../../i18n/locale.js';
import { LoadingLabel } from '../../ui/loading.js';
import { useEffect, useImperativeHandle, useRef, useState, type ReactNode } from 'react';
import type {
  AccountSessionView,
  PluginUiSnapshot,
  PluginUiView,
  IdeaView,
} from '@hi-harness/contracts';
import type {
  PluginChatState,
  PluginChatActions,
  PluginUiInstance,
} from '@hi-harness/plugin-sdk/browser';
import {
  composePluginUi,
  type PluginUiItem,
  type PluginUiModule,
} from '@hi-harness/plugin-sdk/browser';
import { Icon } from '../../ui/components.js';
import { client } from '../../host/chat-client.js';
import { desktopIdentity } from '../../host/account-client.js';

export { composePluginUi };
export type { PluginUiItem };

export function mountPluginSelect(select: HTMLSelectElement, label: string) {
  const container = document.createElement('div');
  select.after(container);
  select.hidden = true;
  select.style.display = 'none';
  const root = createRoot(container);
  const update = () =>
    root.render(
      <UiSelect
        label=""
        accessibleLabel={label}
        value={select.value}
        disabled={select.disabled}
        options={Array.from(select.options)
          .filter((option) => option.value)
          .map((option) => ({
            value: option.value,
            label: option.text,
            disabled: option.disabled,
          }))}
        onChange={(value) => {
          select.value = value;
          select.dispatchEvent(new Event('change', { bubbles: true }));
          update();
        }}
      />,
    );
  update();
  return {
    update,
    unmount() {
      root.unmount();
      container.remove();
    },
  };
}

function mountPluginSwitch(input: HTMLInputElement, label: string) {
  const container = document.createElement('span');
  input.after(container);
  input.hidden = true;
  const root = createRoot(container);
  const update = () =>
    root.render(
      <UiSwitch
        aria-label={label}
        checked={input.checked}
        aria-disabled={input.disabled}
        onClick={() => input.click()}
      />,
    );
  update();
  return {
    update,
    unmount() {
      queueMicrotask(() => root.unmount());
      container.remove();
      input.hidden = false;
    },
  };
}

function pluginAssetUrl(plugin: PluginUiView, path: string, identity = desktopIdentity()) {
  const base =
    '/hh-plugins/' +
    encodeURIComponent(identity ?? '') +
    '/' +
    plugin.pluginId +
    '/' +
    plugin.version +
    '/' +
    plugin.activationId +
    '/';
  return new URL(base + path, desktopBridge() ? 'hh://app/' : location.href).href;
}

export function PluginIcon({ item }: { item: PluginUiItem }) {
  if (
    item.icon === 'ideas' ||
    item.icon === 'apps' ||
    item.icon === 'link' ||
    item.icon === 'puzzle'
  )
    return <Icon name={item.icon} />;
  return <img className="plugin-nav-icon" src={pluginAssetUrl(item.plugin!, item.icon!)} alt="" />;
}

export function usePluginUi() {
  const [snapshot, setSnapshot] = useState<PluginUiSnapshot>();
  const [error, setError] = useState('');
  useEffect(() => {
    let stopped = false;
    let pending = false;
    let loaded = false;
    let timer: ReturnType<typeof setTimeout>;
    async function refresh() {
      if (pending || stopped) return;
      pending = true;
      clearTimeout(timer);
      try {
        const next = await client.pluginUi('desktop');
        if (!stopped) {
          loaded = true;
          setSnapshot((previous) => (previous?.revision === next.revision ? previous : next));
          setError('');
        }
      } catch {
        if (!stopped) {
          setError(t('settings.pluginUi.pluginUiIsUnavailableReconnecting'));
        }
      } finally {
        pending = false;
        if (!stopped) timer = setTimeout(refresh, loaded ? 5000 : 1000);
      }
    }
    void refresh();
    window.addEventListener('hh-plugins-changed', refresh);
    window.addEventListener('focus', refresh);
    return () => {
      stopped = true;
      clearTimeout(timer);
      window.removeEventListener('hh-plugins-changed', refresh);
      window.removeEventListener('focus', refresh);
    };
  }, []);
  return {
    revision: snapshot?.revision ?? '',
    items: snapshot?.items ?? [],
    ideas: snapshot?.ideas ?? [],
    ready: snapshot !== undefined && !error,
    error,
  };
}

export function PluginSurface({
  item,
  session,
  navigate,
  idea,
  placement,
  fallback,
  connectionId,
  onCompose,
  onOpenGoal,
  onMessageSubmitted,
  onMountChange,
  chatState,
  chatActions,
  beforeSubmit,
}: {
  item: PluginUiItem;
  idea?: IdeaView;
  placement?: IdeaView['placements'][number];
  session: AccountSessionView;
  navigate(pageId: string, message?: string, submit?: boolean, contextText?: string): void;
  fallback?: ReactNode;
  connectionId?: string;
  onCompose?(text: string): void;
  onOpenGoal?(goalId: string, title: string): void;
  onMessageSubmitted?(listener: () => void): () => void;
  onMountChange?(mounted: boolean): void;
  chatState?: PluginChatState;
  chatActions?: PluginChatActions;
  beforeSubmit?: React.RefObject<(() => Promise<void>) | undefined>;
}) {
  const container = useRef<HTMLDivElement>(null);
  const chatRef = useRef(chatState);
  chatRef.current = chatState;
  const actionsRef = useRef(chatActions);
  actionsRef.current = chatActions;
  const updateChat = useRef<((state: PluginChatState) => void) | undefined>(undefined);
  useEffect(() => {
    if (chatState) updateChat.current?.(chatState);
  }, [chatState]);
  const navigation = useRef(navigate);
  navigation.current = navigate;
  const compose = useRef(onCompose);
  compose.current = onCompose;
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);
  const [feedback, setFeedback] = useState<{
    host: HTMLElement;
    message: string;
    tone: 'default' | 'danger';
    persistent: boolean;
    id: number;
  }>();
  const feedbackSequence = useRef(0);
  const plugin = item.plugin!;
  const openGoal = useRef(onOpenGoal);
  openGoal.current = onOpenGoal;
  const mountChange = useRef(onMountChange);
  mountChange.current = onMountChange;
  useEffect(() => {
    const stop = new AbortController();
    setFeedback(undefined);
    const element = document.createElement('div');
    element.className = 'plugin-mount';
    const surface = container.current!;
    surface.append(element);
    let mounted: PluginUiInstance | undefined;
    let ready!: () => void;
    const loaded = new Promise<void>((resolve) => {
      ready = resolve;
    });
    const flush = async () => {
      await loaded;
      if (!stop.signal.aborted) await mounted?.beforeSubmit?.();
      if (connectionId) assertActive();
    };
    if (beforeSubmit) beforeSubmit.current = flush;
    setError('');
    setLoading(true);
    const identity = desktopIdentity();
    const assertActive = () => {
      if (stop.signal.aborted || desktopIdentity() !== identity)
        throw new Error('Plugin UI is no longer active');
    };
    const fail = () => {
      if (stop.signal.aborted) return;
      stop.abort();
      updateChat.current = undefined;
      setLoading(false);
      element.replaceChildren();
      setError(t('settings.pluginUi.couldNotLoadThePlugin'));
    };
    const address = pluginAssetUrl(plugin, plugin.definition.entry, identity);
    void (async () => {
      try {
        if (!identity) throw new Error('No active identity');
        const module = (await import(/* @vite-ignore */ address)) as PluginUiModule;
        if (stop.signal.aborted) return;
        if (typeof module.mount !== 'function') throw new Error('Invalid UI entry');
        const initialChat = chatRef.current;
        const instance = await module.mount(element, {
          mountSelect: mountPluginSelect,
          mountSwitch: mountPluginSwitch,
          showFeedback(source, message, tone, persistent = false) {
            if (stop.signal.aborted || !message || desktopIdentity() !== identity) return;
            const host = source.closest('dialog') ?? surface;
            setFeedback({ host, message, tone, persistent, id: ++feedbackSequence.current });
          },
          ...(item.plugin?.definition.contributions.some(
            (c) => c.id === item.contributionId && c.target === 'settings.models',
          ) && {
            async canUseNativeGptImages() {
              assertActive();
              const status = await client.codexInstallation(true);
              const available = ['chatgpt', 'localChatgpt'].includes(status.loginStatus);
              assertActive();
              return available;
            },
          }),
          ...(connectionId &&
            item.plugin?.definition.contributions.some(
              (c) => c.id === item.contributionId && c.target.startsWith('connections.manage.'),
            ) && {
              async setConnectionActive(active: boolean) {
                assertActive();
                if (active) await client.connectChannel(connectionId);
                else await client.disconnectChannel(connectionId, true);
              },
            }),
          ...(connectionId &&
          item.plugin &&
          window.webkit?.messageHandlers?.hh &&
          item.plugin.definition.contributions.some(
            (c) => c.id === item.contributionId && c.target.startsWith('connections.manage.'),
          )
            ? {
                async nativeAction(
                  action: string,
                  input?: Record<string, import('@hi-harness/contracts').JsonValue>,
                ) {
                  assertActive();
                  return window.webkit!.messageHandlers!.hh!.postMessage({
                    method: 'channelAction',
                    connectionId,
                    identity,
                    action,
                    input,
                  }) as Promise<import('@hi-harness/contracts').JsonValue>;
                },
                onNativeProgress(
                  listener: (
                    progress: Record<string, import('@hi-harness/contracts').JsonValue>,
                  ) => void,
                ) {
                  const handle = (e: Event) => {
                    const value = (e as CustomEvent).detail;
                    if (
                      value.identity === identity &&
                      value.connectionId === connectionId &&
                      !stop.signal.aborted
                    )
                      listener(value.progress);
                  };
                  window.addEventListener('hh-channel-progress', handle, { signal: stop.signal });
                  return () => window.removeEventListener('hh-channel-progress', handle);
                },
              }
            : {}),
          ...(initialChat && {
            chat: {
              ...initialChat,
              ...(actionsRef.current?.dismiss && {
                dismiss() {
                  assertActive();
                  actionsRef.current?.dismiss?.();
                },
              }),
              ...(actionsRef.current?.submit && {
                submit(text: string, guide: string) {
                  assertActive();
                  if (!chatRef.current?.disabled) actionsRef.current?.submit?.(text, guide);
                },
              }),
            },
          }),
          pluginId: plugin.pluginId,
          contributionId: item.contributionId!,
          ...(session.account.providerId && { accountProviderId: session.account.providerId }),
          ...(idea &&
            placement && {
              idea: {
                placement,
                start(selection, requestId) {
                  assertActive();
                  return client.startIdea(idea, requestId, selection, desktopLanguage());
                },
                status(keys) {
                  assertActive();
                  return client.ideaStatus(idea, keys);
                },
              },
            }),
          locale: desktopLanguage(),
          ...(connectionId ? { connectionId } : {}),
          scope: {
            tenantId: session.account.tenantId,
            accountId: session.account.accountId,
            agentId: session.agent.agentId,
          },
          signal: stop.signal,
          product: {
            ...(openGoal.current
              ? {
                  openGoal(goalId: string, title: string) {
                    assertActive();
                    openGoal.current?.(goalId, title);
                  },
                }
              : {}),
            connections() {
              assertActive();
              return client.connections();
            },
            startChat(text: string, options?: { submit?: boolean; contextText?: string }) {
              assertActive();
              navigation.current('chat', text, options?.submit ?? true, options?.contextText);
            },
          },
          ...(onCompose
            ? {
                host: {
                  replaceDraft(text: string) {
                    assertActive();
                    compose.current!(text);
                  },
                  onMessageSubmitted(listener: () => void) {
                    assertActive();
                    const unsubscribe = onMessageSubmitted!(() => {
                      try {
                        listener();
                      } catch {
                        console.error('Plugin message handler failed:', plugin.pluginId);
                      }
                    });
                    stop.signal.addEventListener('abort', unsubscribe, { once: true });
                    return () => {
                      unsubscribe();
                      stop.signal.removeEventListener('abort', unsubscribe);
                    };
                  },
                  connections() {
                    assertActive();
                    return client.connections();
                  },
                  goals: {
                    list(cursor?: string) {
                      assertActive();
                      return client.goals(cursor);
                    },
                    follow(input: Parameters<typeof client.followGoal>[0]) {
                      assertActive();
                      return client.followGoal(input);
                    },
                  },
                },
              }
            : {}),
          navigate: (id) => {
            if (!stop.signal.aborted) navigation.current(id);
          },
          client: {
            request(method, path, body) {
              assertActive();
              return client.pluginRequest(plugin.pluginId, method, path, body);
            },
          },
        });
        if (!instance || typeof instance.unmount !== 'function')
          throw new Error('Invalid UI lifecycle');
        if (stop.signal.aborted) instance.unmount();
        else {
          mounted = instance;
          if (instance.updateChat) {
            updateChat.current = (state) => {
              try {
                instance.updateChat!(state);
              } catch {
                fail();
              }
            };
          }
          if (chatRef.current && chatRef.current !== initialChat)
            instance.updateChat?.(chatRef.current);
          mountChange.current?.(true);
        }
      } catch {
        fail();
      } finally {
        ready();
        if (!stop.signal.aborted) setLoading(false);
      }
    })();
    return () => {
      stop.abort();
      ready();
      if (beforeSubmit?.current === flush) beforeSubmit.current = undefined;
      updateChat.current = undefined;
      try {
        if (mounted) mountChange.current?.(false);
        mounted?.unmount();
      } catch {
        console.error('Plugin UI cleanup failed:', plugin.pluginId);
      } finally {
        element.remove();
      }
    };
  }, [
    plugin.pluginId,
    plugin.version,
    plugin.activationId,
    plugin.definition.entry,
    item.contributionId,
    idea,
    placement,
    connectionId,
    session.account.tenantId,
    session.account.accountId,
    session.account.providerId,
    session.agent.agentId,
  ]);
  return (
    <>
      {loading && (
        <p className="plugin-loading" role="status">
          <LoadingLabel>{t('settings.pluginUi.loadingPluginUi')}</LoadingLabel>
        </p>
      )}
      {error && <FeedbackToast tone="danger">{error}</FeedbackToast>}
      <div
        className="plugin-surface"
        data-idea-placement={idea && placement}
        ref={container}
        hidden={Boolean(error)}
      />
      {feedback &&
        createPortal(
          <FeedbackToast
            key={feedback.id}
            tone={feedback.tone}
            blocking={feedback.persistent}
            placement={beforeSubmit && connectionId ? 'top' : 'bottom'}
          >
            {feedback.message}
          </FeedbackToast>,
          feedback.host,
        )}
      {error && fallback}
    </>
  );
}

export function PluginTabs({
  items,
  errors,
  session,
  navigate,
  children,
  notice,
  connectionId,
  beforeSubmit,
  unavailableContent,
}: {
  items: PluginUiItem[];
  errors: string[];
  session: AccountSessionView;
  navigate(pageId: string, message?: string, submit?: boolean, contextText?: string): void;
  children: ReactNode;
  notice?: ReactNode;
  connectionId?: string;
  beforeSubmit?: React.RefObject<PluginUiInstance['beforeSubmit']>;
  unavailableContent?: ReactNode;
}) {
  const [selected, setSelected] = useState('core.sources');
  const current = items.find((item) => item.id === selected) ?? items[0];
  // The footer belongs to the whole dialog, including the built-in Details tab.
  const setupId = beforeSubmit && items.find((item) => item.plugin)?.id;
  const submit = useRef<PluginUiInstance['beforeSubmit']>(undefined);
  useImperativeHandle(beforeSubmit, () => {
    if (!setupId) return undefined;
    return async () => {
      setSelected(setupId);
      if (!submit.current) throw new Error('Plugin setup is unavailable');
      await submit.current();
    };
  }, [setupId]);
  const content = (item: PluginUiItem) =>
    item.plugin
      ? (unavailableContent ?? (
          <PluginSurface
            key={item.plugin.activationId + item.contributionId}
            item={item}
            session={session}
            navigate={navigate}
            {...(connectionId ? { connectionId } : {})}
            {...(item.id === setupId && { beforeSubmit: submit })}
            fallback={item.id.startsWith('core.') ? children : undefined}
          />
        ))
      : children;
  return (
    <section className="plugin-tabs-page">
      {errors.map((error) => (
        <FeedbackToast tone="danger" key={error}>
          {error}
        </FeedbackToast>
      ))}
      {current && items.length > 1 ? (
        <Tabs
          className="hh-underline-tabs plugin-tab-layout"
          variant="secondary"
          selectedKey={current.id}
          onSelectionChange={(key) => setSelected(String(key))}
        >
          <Tabs.ListContainer>
            <Tabs.List
              className="plugin-tabs"
              aria-label={
                connectionId
                  ? t('settings.pluginUi.connectionDetails')
                  : t('settings.pluginUi.connectionsPage')
              }
            >
              {items.map((item) => (
                <Tabs.Tab key={item.id} id={item.id}>
                  {item.label}
                  <Tabs.Indicator />
                </Tabs.Tab>
              ))}
            </Tabs.List>
          </Tabs.ListContainer>
          {notice}
          {items.map((item) => (
            <Tabs.Panel
              key={item.id}
              className="plugin-tab-content"
              id={item.id}
              shouldForceMount={item.id === setupId}
              hidden={item !== current}
            >
              {content(item)}
            </Tabs.Panel>
          ))}
        </Tabs>
      ) : (
        <>
          {notice}
          {current?.plugin ? (
            <section className="plugin-tab-content">{content(current)}</section>
          ) : (
            children
          )}
        </>
      )}
    </section>
  );
}
