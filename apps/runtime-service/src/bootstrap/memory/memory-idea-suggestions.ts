import { createHash } from 'node:crypto';
import {
  ApplicationError,
  startIdeaSchema,
  type IdeaView,
  type RequestContext,
} from '@hi-harness/contracts';
import { createLogger } from '@hi-harness/observability';
import type { PluginHost } from '@hi-harness/plugin-sdk';
import type { PromptService } from '@hi-harness/prompts';
import type { StorageService } from '@hi-harness/storage';
import { z } from 'zod';

const log = createLogger('memory-idea-suggestions');
const ideasPluginId = 'hh-ideas';
const idPrefix = 'suggested-';
const collection = 'memory-idea-suggestions';
const stateId = 'current';
const recentDays = 7;
const minimumMemories = 3;
const maximumSuggestions = 2;
const historyLimit = 20;
const memoryRecheckMs = 60_000;
const memoryRecheckLimit = 128;

export interface SuggestionMemory {
  memoryId: string;
  title: string;
  content: string;
  /** ISO time of the last change, used to keep only recent memories. */
  changedAt: string;
}
interface Suggestion {
  id: string;
  title: string;
  description: string;
  draft: string;
  evidence: string[];
  used?: true;
}
interface SuggestionState {
  day: string;
  locale: 'zh-CN' | 'en';
  suggestions: Suggestion[];
  /** Recently suggested titles, so the next day does not repeat them. */
  history: string[];
}

const modelOutput = z.object({
  suggestions: z
    .array(
      z.object({
        title: z.string().trim().min(1).max(60),
        description: z.string().trim().min(1).max(300),
        draft: z.string().trim().min(1).max(2000),
        memoryIds: z.array(z.string().min(1)).min(1).max(3),
      }),
    )
    .max(5),
});

const evidenceLabel = {
  'zh-CN': '依据你最近的记忆：',
  en: 'Based on your recent memories: ',
} as const;

/**
 * Adds at most two memory-based suggestions to the built-in ideas once a day.
 * Generation starts in the background when the ideas list is read, so inactive
 * accounts never call the model and the list never waits for it. Accounts with
 * fewer than the minimum recent memories skip without marking the day, so a
 * later read on the same day can generate once enough memories exist.
 */
export function withMemoryIdeaSuggestions(
  host: PluginHost,
  deps: {
    storage: StorageService;
    prompts: PromptService;
    memories(context: RequestContext): Promise<SuggestionMemory[]>;
    activeGoals(context: RequestContext): Promise<{ title: string; description: string }[]>;
    locale(): Promise<'zh-CN' | 'en'>;
    complete(context: RequestContext, prompt: string, signal: AbortSignal): Promise<unknown>;
    now?: () => Date;
  },
): PluginHost {
  const running = new Map<string, Promise<void>>();
  // The desktop polls plugin UI. Skipping generation should not turn every poll into a memory read.
  const recheckAfter = new Map<string, number>();
  const now = () => deps.now?.() ?? new Date();
  const today = () => now().toLocaleDateString('en-CA');
  const read = (context: RequestContext) =>
    deps.storage.transaction(context, (tx) => tx.get<SuggestionState>(collection, stateId));

  async function generate(
    context: RequestContext,
    { day, locale, history }: Pick<SuggestionState, 'day' | 'locale' | 'history'>,
  ): Promise<Suggestion[] | null> {
    const since = now().getTime() - recentDays * 86_400_000;
    const memories = (await deps.memories(context)).filter(
      (memory) => Date.parse(memory.changedAt) >= since,
    );
    if (memories.length < minimumMemories) return null;
    const prompt = await deps.prompts.render({
      id: 'memory.idea-suggestions',
      version: '1.0.0',
      variables: {
        language: locale === 'en' ? 'English' : '简体中文',
        materials: JSON.stringify({
          today: day,
          memories: memories.map(({ memoryId, title, content, changedAt }) => ({
            id: memoryId,
            title,
            content: content.slice(0, 600),
            changedAt,
          })),
          goals: (await deps.activeGoals(context)).map(({ title, description }) => ({
            title,
            description: description.slice(0, 300),
          })),
          previous: history,
        }),
      },
    });
    const output = modelOutput.safeParse(
      await deps.complete(context, prompt.text, AbortSignal.timeout(120_000)),
    );
    if (!output.success) throw new ApplicationError('unavailable', 'idea_suggestions_invalid');
    const titles = new Map(memories.map((memory) => [memory.memoryId, memory.title]));
    return output.data.suggestions
      .filter((item) => item.memoryIds.every((id) => titles.has(id)))
      .slice(0, maximumSuggestions)
      .map((item) => ({
        id:
          idPrefix +
          createHash('sha256')
            .update(day + '\n' + item.title)
            .digest('hex')
            .slice(0, 16),
        title: item.title,
        description: item.description,
        draft: item.draft,
        evidence: [...new Set(item.memoryIds)].map((id) => titles.get(id)!),
      }));
  }

  async function refresh(context: RequestContext, key: string, day: string) {
    const previous = (await read(context))?.value;
    if (previous?.day === day) return;
    const locale = await deps.locale();
    let suggestions: Suggestion[] | null;
    try {
      suggestions = await generate(context, { day, locale, history: previous?.history ?? [] });
    } catch (error) {
      // Retry tomorrow instead of on every list read.
      log.warn('idea_suggestions.generation_failed', {
        errorType: error instanceof Error ? error.name : 'Unknown',
        reason: error instanceof ApplicationError ? error.message : undefined,
      });
      suggestions = [];
    }
    if (suggestions === null) {
      recheckAfter.set(key, now().getTime() + memoryRecheckMs);
      if (recheckAfter.size > memoryRecheckLimit)
        recheckAfter.delete(recheckAfter.keys().next().value!);
      return;
    }
    await deps.storage.transaction(context, async (tx) => {
      const saved = await tx.get<SuggestionState>(collection, stateId);
      await tx.put<SuggestionState>(collection, {
        id: stateId,
        expectedRevision: saved?.revision ?? null,
        value: {
          day,
          locale,
          suggestions,
          history: [
            ...suggestions.map((item) => item.title),
            ...(saved?.value.history ?? []),
          ].slice(0, historyLimit),
        },
      });
    });
  }

  function refreshInBackground(context: RequestContext, day: string) {
    const key = [context.scope.tenantId, context.scope.accountId, context.scope.agentId].join('/');
    const blockedUntil = recheckAfter.get(key);
    if (running.has(key) || (blockedUntil !== undefined && now().getTime() < blockedUntil)) return;
    recheckAfter.delete(key);
    running.set(
      key,
      refresh(context, key, day)
        .catch((error: unknown) => {
          log.warn('idea_suggestions.refresh_failed', {
            errorType: error instanceof Error ? error.name : 'Unknown',
          });
        })
        .finally(() => running.delete(key)),
    );
  }

  return {
    ...host,
    async ui(context, platform) {
      const snapshot = await host.ui(context, platform);
      const anchor = snapshot.ideas?.find((idea) => idea.pluginId === ideasPluginId);
      if (!anchor) return snapshot;
      const state = (await read(context))?.value;
      const day = today();
      if (state?.day !== day) {
        refreshInBackground(context, day);
        return snapshot;
      }
      const shown = state.suggestions.filter((item) => !item.used);
      if (shown.length === 0) return snapshot;
      const ideas: IdeaView[] = shown.map((item, index) => ({
        id: item.id,
        placements: ['ideas'],
        group: 'suggested',
        icon: 'memory',
        order: index,
        defaultLocale: state.locale,
        copy: {
          title: item.title,
          description: item.description,
          how:
            evidenceLabel[state.locale] + item.evidence.join(state.locale === 'en' ? '; ' : '；'),
        },
        pluginId: ideasPluginId,
        activationId: anchor.activationId,
      }));
      return {
        ...snapshot,
        ideas: [...snapshot.ideas!, ...ideas],
        revision: snapshot.revision + ':' + shown.map((item) => item.id).join(','),
      };
    },
    async startIdea(context, pluginId, ideaId, body) {
      if (pluginId !== ideasPluginId || !ideaId.startsWith(idPrefix))
        return host.startIdea(context, pluginId, ideaId, body);
      const parsed = startIdeaSchema.safeParse(body);
      if (!parsed.success) throw new ApplicationError('invalid_request', 'Invalid idea selection');
      return deps.storage.transaction(context, async (tx) => {
        const saved = await tx.get<SuggestionState>(collection, stateId);
        const suggestion = saved?.value.suggestions.find(
          (item) => item.id === ideaId && !item.used,
        );
        if (!saved || !suggestion)
          throw new ApplicationError('not_found', 'Suggested idea not found');
        if (parsed.data.previewOnly) return { draft: suggestion.draft };
        // A started suggestion is not shown again.
        await tx.put<SuggestionState>(collection, {
          id: stateId,
          expectedRevision: saved.revision,
          value: {
            ...saved.value,
            suggestions: saved.value.suggestions.map((item) =>
              item.id === ideaId ? { ...item, used: true } : item,
            ),
          },
        });
        return { draft: suggestion.draft };
      });
    },
  };
}
