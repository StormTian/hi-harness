import { browserHistory, createBrowserHistoryPage, quoteCaption } from './history.js';
import { browserRecapMinutes } from '@hi-harness/contracts/browser-activity';
import { createHash } from 'node:crypto';
import { selectRuntimeModel } from '@hi-harness/contracts/model';
import { isAbsolute } from 'node:path';
import { pathToFileURL } from 'node:url';
import { resolveBrowserFile } from './files.js';
import { z } from 'zod';
import { activeTab, pageSnapshot, webAddress, pageAddress } from './browser-state.js';
import { attachmentLines, authorizeImage, browserImage, readImage, uploadImage } from './images.js';
import { pageSnapshotFile } from './snapshots.js';
import { watchSelectionTurns, cancelSelectionTurn } from './selection-progress.js';
import type { BrowserAction, createBrowserActions } from './actions.js';
import { createChatClient, createGatewayClient } from '@hi-harness/client-sdk';
import { createPromptService } from '@hi-harness/prompts';
import { ApplicationError, type ChatSnapshot, type RequestContext } from '@hi-harness/contracts';
import { type BrowserActivityChannel, publishBrowserActivity } from './activity.js';
import { WorkspaceReadError } from '@hi-harness/fs';

export interface BrowserOperations {
  secrets: import('@hi-harness/credentials').SecretStore;
  enableBrowserPlugin(ctx: RequestContext): Promise<void>;
  browserPluginEnabled(ctx: RequestContext): Promise<boolean>;
  humanInputsForRun(
    ctx: RequestContext,
    conversationId: string,
    runId: string,
  ): Promise<readonly import('@hi-harness/contracts').MessageView[]>;
  appendToolMessage(
    ctx: RequestContext,
    message: { conversationId: string; clientMessageId: string; text: string; displayText: string },
  ): Promise<void>;
  mainConversation(ctx: RequestContext): Promise<{ conversationId: string }>;
  actions: ReturnType<typeof createBrowserActions>;
  selectionTurns(
    ctx: RequestContext,
    conversationId: string,
  ): Promise<{ cursor: string; turns: import('@hi-harness/contracts').TurnView[] }>;
  url(): string;
  authenticate(bearer: string, agentId: string): Promise<RequestContext>;
  workspace(ctx: RequestContext): Promise<string>;
  previewRuntimeImage?(
    root: string,
    filename: string,
    snapshot: ChatSnapshot,
  ): Promise<import('@hi-harness/contracts').ArtifactPreview> | undefined;
  channels(): BrowserActivityChannel | undefined;
  markViewed(ctx: RequestContext, conversationId: string, ids: string[]): Promise<void>;
  hasPendingWork(ctx: RequestContext): Promise<boolean>;
  conversation(
    ctx: RequestContext,
    id: string,
  ): Promise<import('@hi-harness/contracts').ConversationView>;
  maintenanceError?(error: unknown): void;
}
export interface Binding {
  bearer: string;
  account: string;
  tenant: string;
  agent: string;
  principal: string;
}
const identifier = z.string().min(1).max(160);
const temporary = z.object({ kind: z.literal('temporary'), key: z.string().uuid() });
const destination = z.discriminatedUnion('kind', [
  temporary,
  z.object({ kind: z.literal('main') }),
  z.object({ kind: z.literal('goal'), goalId: identifier }),
]);
const point = z.object({
  selector: z.string().max(1200),
  textNode: z.number().int().nonnegative().nullable(),
  offset: z.number().int().nonnegative(),
});
const locator = z.object({
  start: point,
  end: point,
  prefix: z.string().max(240),
  suffix: z.string().max(240),
  heading: z.string().max(200),
  file: z.string().max(512).optional(),
  line: z.string().max(40).optional(),
});
const passage = z.object({
  url: pageAddress,
  title: z.string().max(1000),
  quote: z.string().max(12000),
  locator: locator.optional(),
  snapshot: pageSnapshot.optional(),
  unavailable: z.boolean().optional(),
  selectedAt: z.string().datetime(),
  captureTime: z.string().datetime(),
});
const commandName = z.enum([
  'translate',
  'polish',
  'explain',
  'todo',
  'agentTodo',
  'humanTodo',
  'remember',
]);
const commandLanguage = z.enum(['en', 'zh-CN']);
const commandLabel = z.string().trim().min(1).max(64);
const commandDescriptor = z.object({
  id: commandName,
  language: commandLanguage,
  label: commandLabel,
});
const send = z
  .object({
    destination,
    id: z.string().uuid(),
    text: z.string().trim().max(24000),
    images: z.array(browserImage).max(8).optional(),
    passage: passage.optional(),
    taskActionId: z.string().uuid().optional(),
    activeTab: activeTab.optional(),
    tab: activeTab.optional(),
    samePage: z.boolean().optional(),
    command: z.union([z.literal('send'), commandName, commandDescriptor]).optional(),
    language: commandLanguage.optional(),
    // The previous page script echoes an unfamiliar descriptor in the label field.
    commandLabel: z.union([commandLabel, commandDescriptor.transform((c) => c.label)]).optional(),
    pageUnavailable: z.boolean().optional(),
  })
  // An already-open page can relay a command through a previous extension worker.
  .transform(({ command, ...input }) =>
    command && typeof command !== 'string'
      ? { ...input, command: command.id, commandLabel: command.label, language: command.language }
      : { ...input, command },
  )
  .refine((v) => !v.commandLabel || (v.command && v.command !== 'send'))
  .refine(
    (v) =>
      v.text.length > 0 ||
      !!v.images?.length ||
      (!!v.commandLabel && !!(v.passage?.quote || v.tab)),
  )
  .refine(
    (v) =>
      !['todo', 'agentTodo', 'humanTodo', 'remember'].includes(v.command ?? '') ||
      (!!v.commandLabel && v.destination.kind === 'main'),
  );
const summary = z.object({
  id: z.string().uuid(),
  start: z.string().datetime(),
  end: z.string().datetime(),
  pages: z
    .array(
      z.object({
        url: webAddress,
        title: z.string().max(512),
        seconds: z.number().int().min(20),
      }),
    )
    .min(1)
    .max(30),
});
function staticPrompt(id: string, version: string) {
  let pending: Promise<string> | undefined;
  return () =>
    (pending ??= createPromptService()
      .render({ id, version, variables: {} })
      .then(({ text }) => text.trim())
      .catch((error) => {
        pending = undefined;
        throw error;
      }));
}
const pageInstructions = staticPrompt('browser.page-context', '1.2.0');
const previousPageInstructions = staticPrompt('browser.page-context', '1.1.0');
const commandInstructions = staticPrompt('browser.command-reminders', '1.1.0');
let commandReminders: Record<string, string> | undefined;
export async function withCommandReminder(text: string, command: BrowserAction['command']) {
  const reminders = (commandReminders ??= JSON.parse(await commandInstructions()) as Record<
    string,
    string
  >);
  return text + '\n\n<system-reminder>\n' + reminders[command] + '\n</system-reminder>';
}
const imageInstructions = staticPrompt('browser.image-delivery', '1.2.0');

const fail = (code: 'conflict' | 'forbidden' | 'not_found' | 'unavailable' | 'invalid_request') =>
  new ApplicationError(code, code);
export function browserTurnProgress(snapshot: ChatSnapshot) {
  const run = snapshot.runId ? snapshot.runs?.find((r) => r.runId === snapshot.runId) : undefined;
  const state = run?.endedAt ? run.status : snapshot.status;
  if (state === 'idle' || state === 'succeeded' || (run && run.trigger.kind !== 'human')) return;
  const messageId =
    snapshot.turnMessageId ?? (run?.trigger.kind === 'human' ? run.trigger.messageId : undefined);
  const message = snapshot.messages.find((m) => m.id === messageId);
  if (
    !message ||
    message.role !== 'user' ||
    (message.origin && message.origin !== 'human') ||
    message.source?.kind === 'event' ||
    message.source?.kind === 'session'
  )
    return;
  const waiting =
    (state === 'running' || state === 'awaiting_approval') &&
    snapshot.userInputRequests?.some((r) => r.runId === snapshot.runId);
  return { messageId: message.id, state: waiting ? 'awaiting_input' : state };
}
const source = (p: z.infer<typeof passage>) => ({
  title: p.title,
  url: p.url,
  quote: p.quote,
  selectedAt: p.selectedAt,
  ...(p.locator ? { location: p.locator } : {}),
});

export async function browserOperation(
  ops: BrowserOperations,
  b: Binding,
  operation: string,
  data: unknown,
  notify: (value: unknown) => Promise<void>,
  signal: AbortSignal,
  browserId?: string,
) {
  const ctx = await ops.authenticate(b.bearer, b.agent);
  if (
    ctx.scope.accountId !== b.account ||
    ctx.scope.tenantId !== b.tenant ||
    ctx.scope.agentId !== b.agent ||
    ctx.principalId !== b.principal
  )
    throw fail('forbidden');
  if (operation === 'activity') {
    const recap = summary.parse(data);
    const duration = Date.parse(recap.end) - Date.parse(recap.start);
    if (
      !browserRecapMinutes.includes(duration / 60_000) ||
      new Set(recap.pages.map((page) => page.url)).size !== recap.pages.length ||
      recap.pages.reduce((total, page) => total + page.seconds, 0) > duration / 1000
    )
      throw fail('invalid_request');
    return await publishBrowserActivity(
      ops.channels(),
      ctx,
      {
        // ChannelHost adds "chrome-activity:" so queued reports retain their original event ID.
        request_id: recap.id,
        timestamp: recap.end,
        client: { os: 'browser', app: 'hi-chrome', detail: {} },
        body: {
          kind: 'browser.activity.summary',
          windowStart: recap.start,
          windowEnd: recap.end,
          pages: recap.pages,
        },
      },
      signal,
    );
  }
  const gateway = createGatewayClient({ baseUrl: ops.url(), token: b.bearer, agentId: b.agent });
  // The native request already has a deadline. Keep its lifetime for sends that may steer an active run.
  const sendSignal = operation === 'send' ? signal : undefined;
  const chat = createChatClient(
    {
      request: (path, method = 'GET', body) =>
        gateway.request(method, path, body, method === 'POST' ? sendSignal : undefined),
      connect: (o) => gateway.connect({ ...o, mode: 'invalidate' }),
    },
    { includeEvents: false },
  );
  async function conversationView(d: Exclude<z.infer<typeof destination>, { kind: 'temporary' }>) {
    if (d.kind === 'main') return chat.mainConversation();
    const goal = await chat.goal(d.goalId);
    if (goal.ownerPrincipalId !== ctx.principalId) throw fail('forbidden');
    return chat.goalConversationInfo(goal.goalId);
  }
  async function conversation(d: z.infer<typeof destination>, create = false) {
    if (d.kind !== 'temporary') return (await conversationView(d)).conversationId;
    const key = browserSessionKey(d.key);
    return ops.actions.session(
      ctx,
      key,
      create
        ? async () => {
            const { profileId: profile, model } = await sidechatSettings(undefined, true);
            const draft = await chat.createHistoryDraft(profile, 'browser-' + key);
            if (model && !draft.model)
              await chat.selectRuntime(draft.conversationId, { profileId: profile, model });
            return draft.conversationId;
          }
        : undefined,
    );
  }
  async function fileConversation(d: z.infer<typeof destination>) {
    if (d.kind !== 'temporary') return conversationView(d);
    const id = await conversation(d);
    return id ? ops.conversation(ctx, id) : undefined;
  }
  function browserSessionKey(key: string) {
    if (!browserId) throw fail('forbidden');
    return createHash('sha256')
      .update(JSON.stringify([browserId, key]))
      .digest('hex');
  }
  function modelState(s: ChatSnapshot) {
    return { profileId: s.profileId, kind: s.kind, ...(s.model ? { model: s.model } : {}) };
  }
  async function sidechatSettings(id?: string, requireHistory = false) {
    const view = id ? await ops.conversation(ctx, id) : await chat.mainConversation();
    const sources = await chat.historySources();
    const profile = sources.find((s) => s.profileId === view.runtimeProfileId);
    if (profile && !view.runtimeModel?.configurationId)
      return { ...profile, ...(view.runtimeModel && { model: view.runtimeModel }) };
    // Chat resolves inherited profiles and saved model configurations.
    const settings = modelState(
      await chat.get(view.conversationId, 1, { paged: true, source: 'conversation' }),
    );
    if (requireHistory && !sources.some((s) => s.profileId === settings.profileId))
      throw new ApplicationError('invalid_request', 'temporary_unavailable');
    return settings;
  }
  try {
    if (operation === 'sidechats') {
      const { cursor } = z.object({ cursor: identifier.optional() }).parse(data);
      const result = await chat.sidechats({ limit: 20, ...(cursor ? { before: cursor } : {}) });
      return {
        items: result.sessions.map(({ conversationId, title, createdAt }) => ({
          id: conversationId,
          title,
          createdAt,
        })),
        ...(result.nextCursor ? { nextCursor: result.nextCursor } : {}),
      };
    }
    if (operation === 'resumeSidechat') {
      const { id, destination: route } = z
        .object({ id: z.string().uuid(), destination: temporary })
        .parse(data);
      const { sessions } = await chat.sidechats({ limit: 1, onlyId: id });
      if (!sessions.some((s) => s.conversationId === id && !s.archived)) throw fail('forbidden');
      const bound = await ops.actions.session(ctx, browserSessionKey(route.key), async () => id);
      if (bound !== id) throw fail('conflict');
      return route;
    }
    if (operation === 'sidechatModels') {
      const { destination: route } = z.object({ destination: temporary }).parse(data);
      const id = await conversation(route);
      const settings = await sidechatSettings(id, !id);
      return { ...settings, items: await chat.models(settings.profileId) };
    }
    if (operation === 'selectSidechatModel') {
      const v = z
        .object({
          destination: temporary,
          profileId: identifier,
          model: z.strictObject({
            id: z.string().min(1).max(256),
            provider: z.string().min(1).max(256).optional(),
            configurationId: z.string().uuid().optional(),
            accountProviderId: z.string().min(1).max(256).optional(),
            reasoningEffort: z
              .string()
              .regex(/^[a-z][a-z0-9_-]{0,31}$/)
              .optional(),
          }),
        })
        .parse(data);
      const id = (await conversation(v.destination, true))!;
      // The conversation service enforces the side chat's immutable profile and live catalog.
      return modelState(
        await chat.selectRuntime(id, {
          profileId: v.profileId,
          model: selectRuntimeModel(v.model),
        }),
      );
    }
    if (operation === 'actions') {
      const q = z.object({ cursor: identifier.optional() }).parse(data);
      return ops.actions.list(ctx, q.cursor);
    }
    if (operation === 'taskReceipt') {
      const q = z.union([z.object({ id: z.string().uuid() }), z.object({ passage })]).parse(data);
      return ops.actions.receipt(ctx, 'id' in q ? q : { source: source(q.passage) });
    }
    if (operation === 'stopSelection') {
      const { id } = z.strictObject({ id: z.string().uuid() }).parse(data);
      const action = await ops.actions.get(ctx, id);
      if (!action?.selection || !action.source?.location) throw fail('forbidden');
      const snapshot = await ops.selectionTurns(ctx, action.conversationId);
      return cancelSelectionTurn(gateway, action.conversationId, action.selection, snapshot.turns);
    }
    // Old clients may be retrying an operation that already ran. Only replay a confirmed receipt.
    if (operation === 'todo' || operation === 'remember') {
      const { id } = z.object({ id: z.string().uuid() }).parse(data);
      const saved = await ops.actions.get(ctx, id);
      if (!saved || saved.command !== operation || !saved.eventId) throw fail('conflict');
      return {
        eventId: saved.eventId,
        ...(saved.taskId ? { taskId: saved.taskId } : { status: 'duplicate' }),
      };
    }
    if (operation === 'viewed') {
      const v = z.object({ destination, ids: z.array(identifier).min(1).max(60) }).parse(data);
      const id = await conversation(v.destination);
      if (id) await ops.markViewed(ctx, id, [...new Set(v.ids)]);
      return { accepted: true };
    }
    if (operation === 'goals') {
      const { paged } = z
        .object({ paged: z.boolean().optional(), cursor: identifier.optional() })
        .parse(data);
      // Older clients use either a flat list or a page for the retired Goal picker.
      return paged ? { items: [] } : [];
    }
    if (operation === 'uploadImage') return uploadImage(await ops.workspace(ctx), b, data);
    if (operation === 'fileLink') {
      const v = z.object({ destination, path: z.string().min(1).max(8192) }).parse(data);
      if (
        !isAbsolute(v.path) ||
        /^[\\/]{2}|[\x00-\x1f\x7f]/u.test(v.path) ||
        v.path.split(/[\\/]/).includes('..')
      )
        throw fail('invalid_request');
      const view = await fileConversation(v.destination);
      if (!view) throw fail('not_found');
      const workspace = await ops.workspace(ctx);
      const cwd = view.historySession?.cwd;
      const roots = cwd ? [cwd, workspace] : [workspace];
      try {
        const file = await resolveBrowserFile(roots, v.path);
        if (file) return { url: pathToFileURL(file).href };
      } catch (error) {
        if (!(error instanceof WorkspaceReadError && error.code === 'invalid_path')) throw error;
      }
      throw fail('not_found');
    }
    if (operation === 'readImage') {
      const v = z.object({ destination, image: browserImage }).parse(data);
      const view = await authorizeImage(b, v.image, () => fileConversation(v.destination));
      const workspace = await ops.workspace(ctx);
      const cwd = view?.historySession?.cwd;
      return await readImage(cwd ? [cwd, workspace] : [workspace], v.image, notify, async () => {
        // An upload may also be a published artifact. Resolve that fallback only on a file miss.
        const id = (view ?? (await fileConversation(v.destination)))?.conversationId;
        if (id) {
          const snap = await chat.get(id, 1, { paged: true, source: 'conversation' });
          const artifact = snap.artifacts?.find((a) => a.path === v.image.src);
          if (artifact) return chat.previewArtifact(id, artifact.id);
          const preview = await ops.previewRuntimeImage?.(workspace, v.image.src, snap);
          if (preview) return preview;
        }
        return { kind: 'unavailable', reason: 'Image unavailable' };
      });
    }
    if (operation === 'send') {
      const v = send.parse(data),
        p = v.passage;
      let snapshotFile: ReturnType<typeof pageSnapshotFile> | undefined;
      const attached = attachmentLines(b, v.images ?? []);
      const visible = [v.commandLabel, v.text].filter(Boolean).join(' · ');
      let text = [visible, attached].filter(Boolean).join('\n\n');
      const display = v.commandLabel && p?.quote ? text + quoteCaption(p) : text;
      if (v.commandLabel && v.command) text = await withCommandReminder(text, v.command);
      if (v.taskActionId) {
        const action = await ops.actions.get(ctx, v.taskActionId);
        if (
          action?.command !== 'todo' ||
          !action.taskId ||
          action.conversationId !== (await conversation(v.destination))
        )
          throw fail('forbidden');
        text += '\n\nRelated Task ID: ' + action.taskId;
      }
      let pageDetails = '';
      if (p || v.tab) {
        const tab = v.tab ?? { url: p!.url, title: p!.title, at: p!.captureTime };
        const same = !p && v.samePage && !v.commandLabel;
        const target = v.activeTab ?? tab;
        const details = {
          ...(browserId ? { browserId } : {}),
          windowId: target.windowId,
          expectedTabId: target.tabId,
          title: target.title.slice(0, 220),
          ...(same ? { samePage: true } : { url: target.url }),
          ...(p?.quote ? { selectedText: p.quote } : {}),
          ...(v.commandLabel && p?.locator ? { location: p.locator } : {}),
          ...(p && p.url !== target.url ? { selectionUrl: p.url } : {}),
        };
        if (p?.snapshot) {
          snapshotFile = pageSnapshotFile(await ops.workspace(ctx), p, p.snapshot);
          Object.assign(details, {
            snapshotFile: snapshotFile.path,
            ...(p.locator ? { location: p.locator } : {}),
          });
        }
        pageDetails = 'Browser context (reference data): ' + JSON.stringify(details);
      } else if (v.pageUnavailable) pageDetails = 'Browser context: no accessible active webpage.';
      if (pageDetails) text += '\n\n' + pageDetails;
      // Old clients omit the language. Only an existing pre-upgrade send needs its original
      // prompt for idempotent replay. New messages use the operations offered by this desktop.
      let language = v.language;
      if (!language) {
        const prior = await ops.actions.get(ctx, v.id);
        language = prior ? prior.language : 'en';
      }
      if (await ops.browserPluginEnabled(ctx))
        text += '\n\n' + (await (language ? pageInstructions : previousPageInstructions)());
      text += '\n\n' + (await imageInstructions());
      if (text.length > 32000) throw fail('invalid_request');
      const conversationId = (await conversation(v.destination, true))!;
      await snapshotFile?.retain();
      const action: BrowserAction = {
        id: v.id,
        at: new Date().toISOString(),
        command: v.command ?? 'send',
        conversationId,
        destination: v.destination.kind,
        note: v.text || (v.images ?? []).map((i) => i.name).join(', '),
        ...(language ? { language } : {}),
      };
      if (p) action.source = source(p);
      else if (v.tab) action.source = { title: v.tab.title, url: v.tab.url, quote: '' };
      await ops.actions.prepareSend(ctx, action, text);
      signal.throwIfAborted();
      const message = await chat.send(conversationId, text, v.id, {
        response: 'receipt',
        displayText: display,
      });
      if (
        p?.quote &&
        p.locator &&
        (!message.steering || message.steering.receipt.status === 'accepted')
      )
        action.selection = {
          messageId: message.messageId,
          ...(message.steering ? { runId: message.steering.runId } : {}),
        };
      const saved = await ops.actions.record(ctx, action);
      return { accepted: true, ...(saved.selection ? { selection: saved.selection } : {}) };
    }
    if (operation === 'history' || operation === 'watch') {
      const v = z
        .object({
          destination,
          before: z.string().min(1).max(1024).optional(),
          beforeSeq: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).optional(),
          nativePage: z.literal(true).optional(),
          source: z.enum(['conversation', 'native']).optional(),
          nativeCursor: z.string().min(1).max(4096).optional(),
          selectionTurns: z.literal(true).optional(),
        })
        .parse(data);
      const conversationId = await conversation(v.destination);
      if (operation === 'watch' && v.selectionTurns) {
        if (!conversationId) return await notify({ turns: [] });
        const baseline = await ops.selectionTurns(ctx, conversationId);
        return await watchSelectionTurns(gateway, conversationId, baseline, notify, signal);
      }
      if (!conversationId) {
        const empty = {
          messages: [],
          hasEarlier: false,
          sidechat: await sidechatSettings(),
        };
        if (operation === 'watch') await notify(empty);
        return empty;
      }
      const project = createBrowserHistoryPage(b, conversationId, (rows) =>
        ops.actions.quotes(ctx, conversationId, rows),
      );
      return await browserHistory(
        chat,
        conversationId,
        v,
        operation === 'watch',
        project,
        (s) => ({
          ...(v.destination.kind === 'temporary' && {
            sidechat: { ...modelState(s), conversationId: s.conversationId },
          }),
          progress: browserTurnProgress(s),
        }),
        notify,
        signal,
      );
    }
    throw fail('invalid_request');
  } finally {
    chat.close();
  }
}
