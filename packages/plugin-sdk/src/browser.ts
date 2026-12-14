export { mediaModelForm } from './media-model-form.js';
import type {
  ChannelConnectionView,
  ChannelPresentation,
  DataScope,
  FollowGoalInput,
  Goal,
  GoalSummary,
  JsonValue,
  Page,
  PluginUiView,
  PluginDisplayLocalization,
  PluginUiContribution,
} from '@hi-harness/contracts';

export interface PluginChatState {
  conversationId: string;
  data: JsonValue;
  disabled: boolean;
}
export interface PluginChatActions {
  dismiss?(): void;
  submit?(text: string, contextText: string): void;
}
export interface PluginUiInstance {
  unmount(): void;
  updateChat?(state: PluginChatState): void;
  beforeSubmit?(): Promise<void>;
}
export interface PluginUiContext {
  /** Display localized feedback in the originating window or dialog. */
  showFeedback?(
    source: HTMLElement,
    message: string,
    tone: 'default' | 'danger',
    persistent?: boolean,
  ): void;
  canUseNativeGptImages?(): Promise<boolean>;
  mountSelect?(select: HTMLSelectElement, label: string): { update(): void; unmount(): void };
  mountSwitch?(input: HTMLInputElement, label: string): { update(): void; unmount(): void };
  chat?: PluginChatState & PluginChatActions;
  accountProviderId?: string;
  pluginId: string;
  contributionId: string;
  /** Available on a registered idea's selector, bound to this activation and actor. */
  idea?: {
    placement: import('@hi-harness/contracts').IdeaDefinition['placements'][number];
    start(
      selection: JsonValue,
      requestId: string,
    ): Promise<import('@hi-harness/contracts').IdeaStartResult>;
    status(
      keys: readonly (readonly string[])[],
    ): Promise<import('@hi-harness/contracts').IdeaStatus[]>;
  };
  /** Preferred host UI language. An older host may omit it. */
  locale?: string;
  /** Present only when mounted in a connection-detail slot. */
  connectionId?: string;
  /** Reflect a completed login or final logout from the connection management slot. */
  setConnectionActive?(active: boolean): Promise<void>;
  /** Native account management, scoped to this connection and installed channel. */
  nativeAction?(action: string, input?: Record<string, JsonValue>): Promise<JsonValue>;
  onNativeProgress?(listener: (progress: Record<string, JsonValue>) => void): () => void;
  scope: DataScope;
  signal: AbortSignal;
  navigate(pageId: string): void;
  client: { request(method: 'GET' | 'POST', path: string, body?: JsonValue): Promise<JsonValue> };
  /** Scoped product interactions available on plugin pages and slots. */
  product: {
    connections(): Promise<ChannelConnectionView[]>;
    openGoal?(goalId: string, title: string): void;
    /** Open main chat; submit defaults to true, false leaves an editable draft. */
    startChat(text: string, options?: { submit?: boolean; contextText?: string }): void;
  };
  /** Scoped product interactions supplied by the main-chat slot; no provider-specific behavior. */
  host?: {
    replaceDraft(text: string): void;
    /** Fires when a valid human message submission starts; not a delivery receipt. */
    onMessageSubmitted(listener: () => void): () => void;
    connections(): Promise<ChannelConnectionView[]>;
    goals: {
      list(cursor?: string): Promise<Page<GoalSummary>>;
      follow(input: FollowGoalInput): Promise<Goal>;
    };
  };
}
export interface PluginUiModule {
  mount(
    element: HTMLElement,
    context: PluginUiContext,
  ): PluginUiInstance | Promise<PluginUiInstance>;
}
export interface PluginUiItem {
  icon?: PluginUiContribution['icon'];
  id: string;
  label: string;
  order: number;
  replaceable?: boolean;
  plugin?: PluginUiView;
  contributionId?: string;
  layout?: 'document' | 'workspace';
}
function localizedText(fallback: string, translation: string | undefined): string {
  return translation?.trim() || fallback;
}

function ownTranslation<T>(translations: Readonly<Record<string, T>> | undefined, key: string) {
  return translations && Object.hasOwn(translations, key) ? translations[key] : undefined;
}

function pluginTranslation<T>(
  localization: { defaultLocale: string; translations?: Readonly<Record<string, T>> } | undefined,
  locale: string,
): T | undefined {
  if (!localization || locale === localization.defaultLocale) return undefined;
  return ownTranslation(localization.translations, locale);
}

export function localizePluginDisplay<
  T extends {
    name?: string;
    description?: string;
    localization?: PluginDisplayLocalization;
  },
>(manifest: T, locale: string): T {
  const translation = pluginTranslation(manifest.localization, locale);
  if (!translation) return manifest;
  const name = typeof translation.name === 'string' ? translation.name.trim() : '';
  const description =
    typeof translation.description === 'string' ? translation.description.trim() : '';
  return { ...manifest, ...(name ? { name } : {}), ...(description ? { description } : {}) };
}

export function localizeChannelPresentation(
  presentation: ChannelPresentation,
  locale: string,
): ChannelPresentation {
  const translation = pluginTranslation(presentation.localization, locale);
  if (!translation) return presentation;
  return {
    ...presentation,
    name: localizedText(presentation.name, translation.name),
    description: localizedText(presentation.description, translation.description),
    summary: localizedText(presentation.summary, translation.summary),
    sources: presentation.sources.map((source) => ({
      ...source,
      name: localizedText(source.name, ownTranslation(translation.sourceNames, source.id)),
    })),
    abilities: presentation.abilities.map((text, index) =>
      localizedText(text, translation.abilities?.[index]),
    ),
    permissions: presentation.permissions.map((text, index) =>
      localizedText(text, translation.permissions?.[index]),
    ),
  };
}

/** Only host-declared targets are composed. Conflicting replacements leave the core item intact. */
export function composePluginUi(
  target: string,
  kind: 'page' | 'slot',
  core: readonly PluginUiItem[],
  plugins: readonly PluginUiView[],
  locale?: string,
): { items: PluginUiItem[]; errors: string[] } {
  const items = new Map(core.map((item) => [item.id, { ...item }]));
  const errors: string[] = [];
  const replacements = new Map<string, PluginUiItem[]>();
  for (const plugin of plugins) {
    for (const contribution of plugin.definition.contributions) {
      if (contribution.target !== target) continue;
      const id = plugin.pluginId + ':' + contribution.id;
      if (contribution.kind !== kind) {
        errors.push('扩展类型不匹配：' + id);
        continue;
      }
      const item = {
        id,
        label: localizedText(
          contribution.label,
          locale && locale !== plugin.definition.defaultLocale
            ? ownTranslation(contribution.labels, locale)
            : undefined,
        ),
        order: contribution.order ?? 100,
        plugin,
        contributionId: contribution.id,
        ...(contribution.layout ? { layout: contribution.layout } : {}),
        ...(contribution.icon ? { icon: contribution.icon } : {}),
      };
      if (contribution.mode === 'append') {
        if (items.has(id)) errors.push('扩展标识冲突：' + id);
        else items.set(id, item);
      } else {
        const original = core.find((item) => item.id === contribution.replaces && item.replaceable);
        if (!original) {
          errors.push('扩展不能覆盖此位置：' + id);
          continue;
        }
        const list = replacements.get(original.id) ?? [];
        list.push({ ...item, id: original.id, order: original.order });
        replacements.set(original.id, list);
      }
    }
  }
  for (const [id, candidates] of replacements) {
    if (candidates.length === 1) items.set(id, candidates[0]!);
    else errors.push('多个插件覆盖同一位置：' + id);
  }
  return {
    items: [...items.values()].sort((a, b) => a.order - b.order || a.id.localeCompare(b.id)),
    errors,
  };
}

export { mediaServices } from './media-providers.js';
export type { MediaKind, MediaService } from './media-providers.js';
export type { MediaModelFormDefinition } from './media-model-form.js';
