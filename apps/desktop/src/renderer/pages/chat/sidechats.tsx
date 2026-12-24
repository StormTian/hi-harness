import * as Popover from '@radix-ui/react-popover';
import type { NavigationIntentGuard } from './conversation-search.js';
import { useSidechatFork } from './sidechat-fork.js';
import { FeedbackToast } from '../../ui/result-toast.js';
import { useEffect, useRef, useState, type DragEvent, type ReactNode } from 'react';
import { Input } from '@heroui/react/input';
import type { createChatClient } from '@hi-harness/client-sdk';
import type {
  ChatSnapshot,
  SidechatCommand,
  SidechatFolder,
  SidechatSummary,
  SidechatWorkspace,
} from '@hi-harness/contracts';
import { Icon } from '../../ui/components.js';
import { LoadingLabel } from '../../ui/loading.js';
import { UiSelect } from '../../ui/ui-select.js';
import { UiSearchField } from '../../ui/ui-search-field.js';
import { UiEmptyState } from '../../ui/ui-empty-state.js';
import { sidechatEmptyCopy } from './sidechat-empty-copy.js';
import { sidechatDisplayTitle, unreadQuestion, type SeenMessage } from './chat-timeline.js';
import { SidechatCreateMenu } from './sidechat-create-menu.js';
import {
  ProjectSwitcherPopover,
  projectMonogram,
  projectTone,
  readProjectMeta,
  type ProjectListItem,
} from './project-picker.js';
import { harnessLabels, runtimeIcons } from '../harnesses/harness-settings.js';
import { SettingsFormDialog } from '../settings/settings-form-dialog.js';
import { t } from '../../i18n/locale.js';
import { runtimeConnection } from '../../host/chat-client.js';
import {
  createSidechatDraft,
  isSidechatModelRequired,
  readySidechatSources,
  sidechatCreateSources,
  type RuntimeStatus,
} from './sidechat-create.js';
import './sidechats.css';

type Client = ReturnType<typeof createChatClient>;
type Edit = (
  | {
      kind: 'create';
      id: string;
      sources?: SidechatWorkspace['sources'];
      needsPiModel?: boolean;
      /** Some registered profile is installed/connected, even when none can start a side chat. */
      anyAvailable?: boolean;
      unconfirmed?: true;
    }
  | { kind: 'folder-create'; id: string }
  | { kind: 'folder'; folder: SidechatFolder }
  | { kind: 'session'; session: SidechatSummary }
) & { anchor: HTMLButtonElement };
type DragItem = { kind: 'session' | 'folder'; id: string };
type SidebarError = { kind: 'load' | 'open' | 'move'; message: string };

type InboxEntry = {
  status: SidechatSummary['status'];
  updatedAt: string;
  seen: boolean;
  inboxReturnAt?: number;
};

function updateInbox(
  previous: ReadonlyMap<string, InboxEntry>,
  sessions: SidechatSummary[],
  selectedId: string | undefined,
  now: number,
) {
  const next = new Map<string, InboxEntry>();
  for (const { conversationId, status, createdAt, updatedAt = createdAt, archived } of sessions) {
    if (archived) continue;
    const last = previous.get(conversationId);
    const returned = last?.status === 'running' && status !== 'running' && status !== undefined;
    const seen =
      selectedId === conversationId ||
      (!returned && last?.seen === true && last.updatedAt === updatedAt && last.status === status);
    const entry: InboxEntry = { status, updatedAt, seen };
    if (!seen && status !== 'running') {
      if (returned) entry.inboxReturnAt = now;
      else if (last?.inboxReturnAt !== undefined) entry.inboxReturnAt = last.inboxReturnAt;
    }
    next.set(conversationId, entry);
  }
  return next;
}

function sidechatRelTime(iso: string) {
  const minutes = Math.floor((Date.now() - Date.parse(iso)) / 60_000);
  if (!Number.isFinite(minutes) || minutes < 1) return t('desktop.sidechats.now');
  if (minutes < 60) return t('desktop.sidechats.minutes', { count: minutes });
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return t('desktop.sidechats.hours', { count: hours });
  return t('desktop.sidechats.days', { count: Math.floor(hours / 24) });
}

function harnessLabel(kind: string) {
  return Object.hasOwn(harnessLabels, kind)
    ? harnessLabels[kind as keyof typeof harnessLabels]
    : kind;
}

function folderAncestors(folders: ReadonlyMap<string, SidechatFolder>, id: string | null) {
  const ancestors: SidechatFolder[] = [];
  for (let folder = folders.get(id ?? ''); folder; folder = folders.get(folder.parentId ?? ''))
    ancestors.push(folder);
  return ancestors;
}

export function SidechatRuntimePlaceholder({ onConfigure }: { onConfigure?: () => void }) {
  return (
    <button type="button" className="sidechat-runtime-placeholder" onClick={onConfigure}>
      <span>{sidechatEmptyCopy('runtime').title}</span>
      <Icon name="chevron" />
    </button>
  );
}

export function Sidechats({
  client,
  scopeKey,
  navigationGuard,
  visible,
  query,
  onQueryChange,
  onOpenSearch,
  selectedId,
  seenMessages,
  onOpen,
  onNewSidechat,
  onArchived,
  onConfigureRuntime,
  children,
}: {
  client: Client;
  scopeKey?: string;
  navigationGuard: NavigationIntentGuard;
  visible: boolean;
  query: string;
  onQueryChange(value: string): void;
  onOpenSearch?(): void;
  selectedId?: string | undefined;
  seenMessages: ReadonlyMap<string, SeenMessage>;
  onOpen(chat: ChatSnapshot, unreadId?: string): void;
  onNewSidechat?(draft: {
    projectId: string | null;
    projectName?: string | undefined;
    sources: SidechatWorkspace['sources'];
  }): void;
  onArchived(id: string): void;
  onConfigureRuntime(): void;
  children: ReactNode;
}) {
  const [workspace, setWorkspace] = useState<SidechatWorkspace>();
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<SidebarError>();
  const [opening, setOpening] = useState(false);
  const [creating, setCreating] = useState(false);
  const creatingRef = useRef(0);
  const createWrite = useRef(0);
  // The write belongs to the sidebar, not to the dismissible editor.
  const pendingDraft = useRef<
    | {
        id: string;
        profileId: string;
        sources: SidechatWorkspace['sources'];
        anyAvailable: boolean;
      }
    | undefined
  >(undefined);
  const createVersion = useRef(0);
  const [edit, setEdit] = useState<Edit>();
  const [menu, setMenu] = useState<{
    session: SidechatSummary;
    anchor: HTMLButtonElement;
    point: DOMRect;
  }>();
  const fork = useSidechatFork(
    client,
    (chat) => {
      onQueryChange('');
      setShowArchived(false);
      onOpen(chat);
    },
    scopeKey,
    navigationGuard,
  );
  useEffect(() => {
    if (!visible) setMenu(undefined);
  }, [visible]);
  const [collapsed, setCollapsed] = useState(new Set<string>());
  const [showArchived, setShowArchived] = useState(false);
  const [workingOpen, setWorkingOpen] = useState(true);
  const [settledOpen, setSettledOpen] = useState(true);
  const [settledLimit, setSettledLimit] = useState(15);
  const [inbox, setInbox] = useState(new Map<string, InboxEntry>());
  const selected = useRef(selectedId);

  function markSeen(id: string) {
    setInbox((previous) => {
      const entry = previous.get(id);
      if (!entry || entry.seen) return previous;
      const { status, updatedAt } = entry;
      return new Map(previous).set(id, { status, updatedAt, seen: true });
    });
  }

  useEffect(() => {
    selected.current = selectedId;
    if (selectedId) markSeen(selectedId);
  }, [selectedId]);

  const [settledOverrides, setSettledOverrides] = useState<Record<string, boolean>>(() => {
    try {
      return JSON.parse(window.localStorage?.getItem('hh.sidechat.settled') ?? '{}') ?? {};
    } catch (error) {
      console.warn('Could not load settled side chats', error);
      return {};
    }
  });
  function saveSettledOverrides(next: Record<string, boolean>) {
    setSettledOverrides(next);
    try {
      window.localStorage?.setItem('hh.sidechat.settled', JSON.stringify(next));
    } catch (error) {
      console.warn('Could not save settled side chats', error);
    }
  }

  function isSessionSettled(session: SidechatSummary): boolean {
    if (session.archived || session.status === 'running' || session.status === 'attention')
      return false;
    const override = settledOverrides[session.conversationId];
    if (override !== undefined) return override;
    if (session.autoSettled) return true;
    if (inbox.get(session.conversationId)?.inboxReturnAt !== undefined) return false;
    const ageMs = Date.now() - Date.parse(session.updatedAt ?? session.createdAt);
    return Number.isFinite(ageMs) && ageMs > 7 * 24 * 3600_000;
  }
  const [dragged, setDragged] = useState<DragItem>();
  const [dropTarget, setDropTarget] = useState<string | null>();
  const [moving, setMoving] = useState(false);
  const [moveUnconfirmed, setMoveUnconfirmed] = useState(false);
  const [selectedProjectId, setSelectedProjectId] = useState<string | null>(null);
  const [projectPickerOpen, setProjectPickerOpen] = useState(false);
  const dragHover = useRef<{ id: string; timer: ReturnType<typeof setTimeout> } | undefined>(
    undefined,
  );
  const workspaceRequest = useRef<Promise<SidechatWorkspace | undefined> | undefined>(undefined);
  const snapshotCache = useRef(new Map<string, ChatSnapshot>());
  const openVersion = useRef(0);
  const readyCache = useRef<
    | { key: string; at: number; result: Awaited<ReturnType<typeof readySidechatSources>> }
    | undefined
  >(undefined);
  const workspaceRefreshPending = useRef(false);
  const invalidatedIds = useRef(new Set<string>());
  const unrelatedIds = useRef(new Set<string>());
  const version = useRef(0);
  const mounted = useRef(true);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      createVersion.current++;
      version.current++;
      clearTimeout(dragHover.current?.timer);
    };
  }, []);

  function refresh(invalidate = false): Promise<SidechatWorkspace | undefined> {
    if (workspaceRequest.current) {
      if (invalidate) workspaceRefreshPending.current = true;
      return workspaceRequest.current;
    }
    workspaceRefreshPending.current = false;
    const request = ++version.current;
    const changedIds = invalidatedIds.current;
    invalidatedIds.current = new Set();
    if (!invalidate) setLoading(true);
    const pending = Promise.resolve()
      .then(() => client.sidechats())
      .then(
        (next) => {
          if (request !== version.current || !mounted.current) return undefined;
          // A sync frame contains IDs for Main Chat and Goals too. Once a fresh
          // list has ruled one out, ignore its subsequent streaming updates.
          if (changedIds.size && !next.pendingOrigins) {
            const other = unrelatedIds.current;
            for (const session of next.sessions) changedIds.delete(session.conversationId);
            if (other.size + changedIds.size > 100) other.clear();
            for (const id of changedIds) other.add(id);
          }
          const now = Date.now();
          const currentId = selected.current;
          setInbox((previous) => updateInbox(previous, next.sessions, currentId, now));
          setWorkspace(next);
          setMoveUnconfirmed(false);
          setError((previous) => (invalidate && previous?.kind === 'open' ? previous : undefined));
          return next;
        },
        () => {
          // Avoid stacking a blocking error toast during transient background sync reconnects
          // when an existing list is already visible.
          if (request === version.current && mounted.current && (!invalidate || !workspace))
            setError({ kind: 'load', message: t('desktop.sidechats.loadFailed') });
          return undefined;
        },
      )
      .finally(() => {
        if (workspaceRequest.current !== pending) return;
        workspaceRequest.current = undefined;
        if (request === version.current && mounted.current) setLoading(false);
        // A local write may also have invalidated a read carrying a worker's
        // final update. Reconcile both changes once the older request retires.
        if ((workspaceRefreshPending.current || request !== version.current) && mounted.current)
          void refresh(true);
      });
    workspaceRequest.current = pending;
    return pending;
  }

  useEffect(() => {
    if (!visible) return;
    void refresh();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const changed = (event: Event) => {
      const ids = (event as CustomEvent<string[] | undefined>).detail;
      if (!ids) {
        clearTimeout(timer);
        timer = undefined;
        void refresh(true);
        return;
      }
      for (const id of ids) if (!unrelatedIds.current.has(id)) invalidatedIds.current.add(id);
      if (!invalidatedIds.current.size || timer) return;
      timer = setTimeout(() => {
        timer = undefined;
        if (invalidatedIds.current.size) void refresh(true);
      }, 500);
    };
    window.addEventListener('hh-sidechats-changed', changed);
    // Only poll when the shared sync socket is unavailable.
    const fallback = setInterval(() => {
      if (
        !runtimeConnection.isConnected() &&
        document.visibilityState === 'visible' &&
        !workspaceRequest.current
      )
        void refresh(true);
    }, 3000);
    return () => {
      version.current++;
      workspaceRequest.current = undefined;
      workspaceRefreshPending.current = false;
      invalidatedIds.current.clear();
      unrelatedIds.current.clear();
      window.removeEventListener('hh-sidechats-changed', changed);
      clearTimeout(timer);
      clearInterval(fallback);
    };
  }, [visible, client]);

  async function open(id: string, unread = false) {
    const seq = ++openVersion.current;
    setError(undefined);
    const cached = snapshotCache.current.get(id);
    const entry = inbox.get(id);
    const hasUnseen = Boolean(entry && !entry.seen);
    if (cached && !hasUnseen && !unread) {
      // T3-style instant switch for already-read chats: show cached snapshot
      // immediately (0ms), then silently sync in background if messages changed.
      onOpen(cached);
      const refreshIntent = navigationGuard.capture();
      void client
        .get(id)
        .then((fresh) => {
          snapshotCache.current.set(id, fresh);
          const changed =
            fresh.messages?.length !== cached.messages?.length ||
            fresh.runs?.length !== cached.runs?.length ||
            fresh.profileId !== cached.profileId;
          if (
            changed &&
            mounted.current &&
            seq === openVersion.current &&
            navigationGuard.isCurrent(refreshIntent) &&
            selected.current === id
          ) {
            onOpen(fresh);
          }
        })
        .catch(() => {});
      return;
    }
    const intent = navigationGuard.beginLookup();
    const current = () =>
      mounted.current && seq === openVersion.current && navigationGuard.isCurrent(intent);
    setOpening(true);
    try {
      const chat = unread ? await client.get(id, 200, { paged: true }) : await client.get(id);
      if (!current()) return;
      snapshotCache.current.set(id, chat);
      const lastSeen = unread ? seenMessages.get(id) : undefined;
      let anchor = unread ? unreadQuestion(chat, lastSeen) : undefined;
      let view = chat;
      if (anchor === null) {
        // Bound automatic backfill to one adjacent page, even for a stale read marker.
        const nativeCursor = chat.nativeWindow?.next;
        const beforeSeq = chat.messageWindow?.firstSeq;
        const beforeMessageId = chat.messages[0]?.id;
        const cursor = nativeCursor
          ? { nativeCursor }
          : beforeSeq
            ? { beforeSeq }
            : beforeMessageId
              ? { beforeMessageId }
              : undefined;
        if (cursor) {
          try {
            const older = await client.get(id, 200, { paged: true, ...cursor });
            if (!current()) return;
            const combined = {
              ...chat,
              messages: [...older.messages, ...chat.messages],
              runs: [...(older.runs ?? []), ...(chat.runs ?? [])],
              hasEarlier: !!older.hasEarlier,
            };
            anchor = unreadQuestion(combined, lastSeen);
            if (anchor) view = combined;
          } catch {
            // An expired history cursor must not prevent opening the newest page.
          }
        }
      }
      if (current()) {
        onOpen(view, anchor ?? undefined);
        markSeen(id);
      }
    } catch {
      if (current()) {
        setError({ kind: 'open', message: t('desktop.sidechats.openFailed') });
      }
    } finally {
      navigationGuard.endLookup(intent);
      if (mounted.current && seq === openVersion.current) setOpening(false);
    }
  }

  function created(chat: ChatSnapshot, intent: number) {
    if (!mounted.current) return;
    snapshotCache.current.set(chat.conversationId, chat);
    const assignedProjectId =
      selectedProjectId && !selectedProjectId.startsWith('repo:') ? selectedProjectId : null;
    version.current++;
    setLoading(false);
    setWorkspace(
      (current) =>
        current && {
          ...current,
          sessions: [
            {
              conversationId: chat.conversationId,
              title: chat.title ?? t('settings.App.newSideChat'),
              profileId: chat.profileId,
              folderId: assignedProjectId,
              archived: false,
              createdAt: new Date().toISOString(),
            },
            ...current.sessions.filter((session) => session.conversationId !== chat.conversationId),
          ],
        },
    );
    if (assignedProjectId) {
      void manage({
        action: 'move',
        conversationId: chat.conversationId,
        folderId: assignedProjectId,
      }).catch(() => {});
    }
    if (!navigationGuard.isCurrent(intent)) return;
    onQueryChange('');
    setShowArchived(false);
    onOpen(chat);
  }

  async function createChat(anchor: HTMLButtonElement, id?: string) {
    if (creatingRef.current) return;
    const intent = navigationGuard.advance();
    const request = ++createVersion.current;
    const currentRequest = () => mounted.current && request === createVersion.current;
    creatingRef.current = request;
    setCreating(true);
    let edit: Extract<Edit, { kind: 'create' }> = {
      kind: 'create',
      id: pendingDraft.current?.id ?? id ?? crypto.randomUUID(),
      anchor,
    };
    setEdit((current) => (current?.kind === 'create' ? edit : current));

    try {
      let sources = pendingDraft.current?.sources;
      let needsPiModel = false;
      let anyAvailable = pendingDraft.current?.anyAvailable ?? false;
      if (!sources) {
        try {
          const current = await (workspaceRequest.current ??
            (workspace && error?.kind !== 'load' ? Promise.resolve(workspace) : refresh()));
          if (!currentRequest()) return;
          if (!current) {
            setEdit(edit);
            return;
          }
          const sourcesKey = current.sources.map((s) => `${s.kind}:${s.profileId}`).join('|');
          const cached = readyCache.current;
          if (cached && cached.key === sourcesKey && Date.now() - cached.at < 60_000) {
            ({ sources, needsPiModel, anyAvailable } = cached.result);
          } else {
            const ready = await readySidechatSources(client, current.sources);
            if (ready.sources.length > 0) {
              readyCache.current = { key: sourcesKey, at: Date.now(), result: ready };
            }
            ({ sources, needsPiModel, anyAvailable } = ready);
          }
        } catch {
          if (currentRequest()) setEdit(edit);
          return;
        }
      }

      if (!currentRequest()) return;
      setError(undefined);
      const rejectedProfiles = new Set<string>();
      while (currentRequest()) {
        if (sources.length === 0) {
          setEdit({ ...edit, sources, needsPiModel, anyAvailable });
          return;
        }
        const ordered = sidechatCreateSources(sources, 'loaded').sources;
        // Reuse both keys until confirmed: the service deduplicates clientConversationId.
        // A sidebar refresh cannot resolve this key to its server-generated conversation ID.
        const draft = (pendingDraft.current ??= {
          id: edit.id,
          profileId: ordered[0]!.profileId,
          sources: ordered,
          anyAvailable,
        });
        try {
          createWrite.current = request;
          const chat = await createSidechatDraft(client, draft.profileId, draft.id);
          pendingDraft.current = undefined;
          if (currentRequest()) {
            setEdit(undefined);
            created(chat, intent);
          } else if (mounted.current) {
            void refresh(true);
          }
          return;
        } catch (error) {
          if (!isSidechatModelRequired(error)) {
            // Keep the pending identity even if closing the editor invalidated this request.
            if (currentRequest()) setEdit({ ...edit, sources, anyAvailable, unconfirmed: true });
            return;
          }
          pendingDraft.current = undefined;
          createWrite.current = 0;
          if (!currentRequest()) return;

          rejectedProfiles.add(draft.profileId);
          readyCache.current = undefined;
          needsPiModel = true;
          sources = [];
          try {
            // An in-flight list may predate the rejection. Wait before reading current sources.
            await workspaceRequest.current;
            if (!currentRequest()) return;
            const current = await refresh();
            if (!currentRequest()) return;
            if (current) {
              // A catalog read can still list a model after the service rejected the draft.
              ({ sources, anyAvailable } = await readySidechatSources(
                client,
                current.sources.filter((source) => !rejectedProfiles.has(source.profileId)),
              ));
            }
          } catch {
            // The Pi configuration hint is still valid when discovery fails.
          }
          if (sources.length) edit = { ...edit, id: crypto.randomUUID() };
        }
      }
    } finally {
      if (creatingRef.current === request) {
        creatingRef.current = 0;
        createWrite.current = 0;
        if (mounted.current) setCreating(false);
      }
    }
  }

  function closeEditor() {
    // Closing the dialog also cancels pending readiness checks, including retries.
    createVersion.current++;
    // A write already sent still owns the lock until its outcome is known.
    if (!createWrite.current) {
      creatingRef.current = 0;
      setCreating(false);
    }
    setEdit(undefined);
  }

  async function manage(command: SidechatCommand) {
    const selection = navigationGuard.capture();
    await client.manageSidechats(command);
    if (!mounted.current) return;
    // The confirmed write wins over a list request that started before it.
    version.current++;
    setLoading(false);
    setWorkspace((current) => {
      if (!current) return current;
      if (command.action === 'folder-create')
        return {
          ...current,
          folders: [
            ...current.folders,
            { id: command.folderId, name: command.name, parentId: command.parentId ?? null },
          ],
        };
      if (command.action === 'folder-rename')
        return {
          ...current,
          folders: current.folders.map((folder) =>
            folder.id === command.folderId ? { ...folder, name: command.name } : folder,
          ),
        };
      if (command.action === 'folder-move')
        return {
          ...current,
          folders: current.folders.map((folder) =>
            folder.id === command.folderId ? { ...folder, parentId: command.parentId } : folder,
          ),
        };
      if (command.action === 'folder-delete') {
        const parentId = current.folders.find((folder) => folder.id === command.folderId)!.parentId;
        return {
          ...current,
          folders: current.folders
            .filter((folder) => folder.id !== command.folderId)
            .map((folder) =>
              folder.parentId === command.folderId ? { ...folder, parentId } : folder,
            ),
          sessions: current.sessions.map((session) =>
            session.folderId === command.folderId ? { ...session, folderId: parentId } : session,
          ),
        };
      }
      return {
        ...current,
        sessions: current.sessions.map((session) => {
          if (session.conversationId !== command.conversationId) return session;
          if (command.action === 'rename') return { ...session, title: command.name };
          if (command.action === 'move') return { ...session, folderId: command.folderId };
          return { ...session, archived: command.archived };
        }),
      };
    });
    // Renaming updates data only. Reopening the row would start another
    // selection and could acknowledge a reminder that is still loading.
    if (command.action === 'rename') {
      const cached = snapshotCache.current.get(command.conversationId);
      if (cached)
        snapshotCache.current.set(command.conversationId, { ...cached, title: command.name });
      return;
    }
    if (command.action === 'folder-create' && navigationGuard.isCurrent(selection))
      onQueryChange('');
    if (command.action === 'archive' && command.conversationId === selectedId) {
      // Restoring the same chat also withdraws a deferred return to Main Chat.
      navigationGuard.redirectWhenIdle(
        selection,
        command.archived
          ? () => {
              if (mounted.current && selected.current === command.conversationId)
                onArchived(command.conversationId);
            }
          : undefined,
      );
    }
  }

  const needle = query.trim().toLocaleLowerCase();
  const matches = (title: string) =>
    sidechatDisplayTitle(title).toLocaleLowerCase().includes(needle);
  const sessions =
    workspace?.sessions.filter(
      (session) => !session.external && session.archived === showArchived,
    ) ?? [];
  const folders = workspace?.folders ?? [];
  const listEmpty =
    !sessions.some((session) => matches(session.title)) &&
    !folders.some((folder) => matches(folder.name));
  const noRuntime = Boolean(workspace && !workspace.sources.length);
  const visibleError = loading ? undefined : error;
  const showPendingOrigins = Boolean(
    !loading && !visibleError && !noRuntime && workspace?.pendingOrigins,
  );
  const showEmptyStates = !loading && !creating && !moving && !visibleError && !showPendingOrigins;
  const emptyKind = needle ? 'search' : showArchived ? 'archived' : 'chats';
  const showRuntimePlaceholder = showEmptyStates && emptyKind === 'chats' && noRuntime;
  const showListEmptyState = showEmptyStates && listEmpty;
  const emptyCopy = sidechatEmptyCopy(emptyKind);
  const foldersById = new Map(folders.map((folder) => [folder.id, folder]));
  const visibleFolders = new Set<string>();

  for (const folder of folders)
    if (matches(folder.name))
      for (const ancestor of folderAncestors(foldersById, folder.id))
        visibleFolders.add(ancestor.id);

  for (const session of sessions)
    if (matches(session.title))
      for (const ancestor of folderAncestors(foldersById, session.folderId))
        visibleFolders.add(ancestor.id);

  const canDrag = !fork.busy && !creating && !edit && !moving && !moveUnconfirmed;
  const createDisabled = !canDrag || Boolean(dragged);

  function finishDrag() {
    clearTimeout(dragHover.current?.timer);
    dragHover.current = undefined;
    setDragged(undefined);
    setDropTarget(undefined);
  }

  function canDrop(parentId: string | null) {
    if (!dragged || !canDrag) return false;
    if (dragged.kind === 'session') {
      const session = sessions.find((session) => session.conversationId === dragged.id);
      return Boolean(session && session.folderId !== parentId);
    }
    const source = foldersById.get(dragged.id);
    return Boolean(
      source &&
        source.parentId !== parentId &&
        !folderAncestors(foldersById, parentId).some((folder) => folder.id === dragged.id),
    );
  }

  function startDrag(event: DragEvent, item: DragItem) {
    event.stopPropagation();
    event.dataTransfer.effectAllowed = 'move';
    event.dataTransfer.setData('application/x-hh-sidechat', `${item.kind}:${item.id}`);
    setDragged(item);
  }

  function dragOver(event: DragEvent, parentId: string | null) {
    if (!dragged) return;
    event.stopPropagation();
    if (!canDrop(parentId)) {
      event.dataTransfer.dropEffect = 'none';
      setDropTarget(undefined);
      clearTimeout(dragHover.current?.timer);
      dragHover.current = undefined;
      return;
    }
    event.preventDefault();
    event.dataTransfer.dropEffect = 'move';
    setDropTarget(parentId);
    if (parentId && collapsed.has(parentId) && dragHover.current?.id !== parentId) {
      clearTimeout(dragHover.current?.timer);
      dragHover.current = {
        id: parentId,
        timer: setTimeout(
          () =>
            setCollapsed((previous) => {
              const next = new Set(previous);
              next.delete(parentId);
              return next;
            }),
          600,
        ),
      };
    }
  }

  function dragLeave(event: DragEvent) {
    if (event.currentTarget.contains(event.relatedTarget as Node | null)) return;
    clearTimeout(dragHover.current?.timer);
    dragHover.current = undefined;
    setDropTarget(undefined);
  }

  async function drop(event: DragEvent, parentId: string | null) {
    event.preventDefault();
    event.stopPropagation();
    if (!canDrop(parentId)) return;
    const item = dragged!;
    finishDrag();
    setMoving(true);
    try {
      await manage(
        item.kind === 'session'
          ? { action: 'move', conversationId: item.id, folderId: parentId }
          : { action: 'folder-move', folderId: item.id, parentId },
      );
      if (mounted.current && parentId)
        setCollapsed((previous) => {
          const next = new Set(previous);
          next.delete(parentId);
          return next;
        });
    } catch {
      if (mounted.current) {
        setMoveUnconfirmed(true);
        setError({ kind: 'move', message: t('desktop.sidechats.moveUnconfirmed') });
      }
    } finally {
      if (mounted.current) setMoving(false);
    }
  }

  const activeItems: SidechatSummary[] = [];
  const workingItems: SidechatSummary[] = [];
  const settledItems: SidechatSummary[] = [];
  const returnAt = (session: SidechatSummary) =>
    inbox.get(session.conversationId)?.inboxReturnAt ?? 0;
  const sessionStatusKind = (session: SidechatSummary) => {
    const isSelected = selectedId === session.conversationId;
    const entry = inbox.get(session.conversationId);
    const seen = isSelected || entry?.seen;
    return session.status === 'running'
      ? ('running' as const)
      : !seen && session.status === 'attention'
        ? ('attention' as const)
        : !seen && (session.status === 'review' || entry?.inboxReturnAt !== undefined)
          ? ('review' as const)
          : ('done' as const);
  };

  const folderById = new Map(folders.map((folder) => [folder.id, folder]));
  const projectMetaMap = readProjectMeta();
  const projectMap = new Map<string, ProjectListItem>();
  const rankMap = { attention: 0, running: 1, review: 2 };

  for (const folder of folders) {
    projectMap.set(folder.id, {
      id: folder.id,
      name: folder.name,
      folder,
      meta: projectMetaMap[folder.id],
      activeCount: 0,
    });
  }
  const folderByName = new Map(folders.map((folder) => [folder.name, folder.id]));
  for (const session of sessions) {
    const repoName = session.repo?.trim();
    const projectId =
      session.folderId ?? (repoName ? (folderByName.get(repoName) ?? `repo:${repoName}`) : null);
    if (!projectId) continue;
    let item = projectMap.get(projectId);
    if (!item && repoName) {
      item = { id: projectId, name: repoName, virtualRepo: true, activeCount: 0 };
      projectMap.set(projectId, item);
    }
    if (!item) continue;
    if (!isSessionSettled(session)) {
      item.activeCount += 1;
      const kind = sessionStatusKind(session);
      if (kind !== 'done' && (!item.urgentStatus || rankMap[kind] < rankMap[item.urgentStatus])) {
        item.urgentStatus = kind;
      }
    }
  }
  const projectItems = [...projectMap.values()];
  const selectedProject = selectedProjectId ? projectMap.get(selectedProjectId) : undefined;
  const matchesProject = (session: SidechatSummary) => {
    if (!selectedProjectId || !selectedProject) return true;
    if (selectedProject.virtualRepo) return session.repo?.trim() === selectedProject.name;
    return session.folderId === selectedProject.id || session.repo?.trim() === selectedProject.name;
  };

  for (const session of sessions) {
    if (!matchesProject(session)) continue;
    if (!matches(session.title)) continue;
    const settled = !showArchived && isSessionSettled(session);
    if (showArchived) activeItems.push(session);
    else if (session.status === 'running') workingItems.push(session);
    else if (settled) settledItems.push(session);
    else activeItems.push(session);
  }
  if (!showArchived) activeItems.sort((a, b) => returnAt(b) - returnAt(a));

  const rows = (items: SidechatSummary[]) =>
    items.map((session) => {
      const kind =
        session.runtimeKind ??
        workspace?.sources.find((source) => source.profileId === session.profileId)?.kind;
      const harnessBadge = session.sourceLabel ?? (kind && harnessLabel(kind));
      const harnessIcon =
        kind && Object.hasOwn(runtimeIcons, kind)
          ? runtimeIcons[kind as keyof typeof runtimeIcons]
          : undefined;
      const settled = isSessionSettled(session);
      const assignedFolder = session.folderId ? folderById.get(session.folderId) : undefined;
      const repoLabel = session.repo?.trim() || assignedFolder?.name || undefined;
      const isSelected = selectedId === session.conversationId;
      const entry = inbox.get(session.conversationId);
      const seen = isSelected || entry?.seen;
      const statusKind = settled
        ? 'done'
        : session.status === 'running'
          ? 'running'
          : !seen && session.status === 'attention'
            ? 'attention'
            : !seen && (session.status === 'review' || entry?.inboxReturnAt !== undefined)
              ? 'review'
              : 'done';
      const statusText =
        statusKind === 'running'
          ? t('desktop.sidechats.working')
          : statusKind === 'attention'
            ? t('desktop.sidechats.attention')
            : statusKind === 'review'
              ? t('desktop.sidechats.done')
              : sidechatRelTime(session.updatedAt ?? session.createdAt);
      const subLeft = session.branch
        ? `⎇ ${session.branch}`
        : session.toolCount
          ? t('desktop.sidechats.steps', { count: session.toolCount })
          : '';

      const hasCodeMeta = !settled && Boolean(repoLabel || subLeft);

      return (
        <div
          className={`sidechat-row sidechat-t3-card${hasCodeMeta ? ' is-rich' : ' is-compact'}${settled ? ' is-settled' : ''}`}
          data-status={statusKind}
          key={session.conversationId}
        >
          <button
            type="button"
            className="sidechat-open"
            draggable={canDrag}
            data-dragging={
              (dragged?.kind === 'session' && dragged.id === session.conversationId) || undefined
            }
            onDragStart={(event) =>
              startDrag(event, { kind: 'session', id: session.conversationId })
            }
            onDragEnd={finishDrag}
            aria-current={isSelected ? 'page' : undefined}
            data-harness={harnessBadge || undefined}
            data-ui-tooltip={
              session.summaryLine
                ? `${sidechatDisplayTitle(session.title)}\n${session.summaryLine}`
                : sidechatDisplayTitle(session.title)
            }
            disabled={opening}
            onContextMenu={(event) => {
              if (!canDrag) return;
              event.preventDefault();
              const anchor = event.currentTarget;
              const rect = anchor.getBoundingClientRect();
              const point =
                event.clientX || event.clientY
                  ? new DOMRect(event.clientX, event.clientY)
                  : new DOMRect(rect.left, rect.bottom);
              setMenu({ session, anchor, point });
            }}
            onKeyDown={(event) => {
              if (
                !canDrag ||
                !(event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10'))
              )
                return;
              event.preventDefault();
              const anchor = event.currentTarget;
              const rect = anchor.getBoundingClientRect();
              setMenu({ session, anchor, point: new DOMRect(rect.left, rect.bottom) });
            }}
            onClick={() => void open(session.conversationId, statusKind === 'review')}
          >
            {hasCodeMeta ? (
              <span className="sidechat-row-body">
                {repoLabel && (
                  <span className="sidechat-t3-line1">
                    <span className="sidechat-t3-repo">
                      <span
                        className={`sidechat-t3-mono tone-${projectTone(repoLabel)}`}
                        aria-hidden="true"
                      >
                        {projectMonogram(repoLabel)}
                      </span>
                      <span className="sidechat-t3-repo-name">{repoLabel}</span>
                    </span>
                    <span className={`sidechat-t3-status is-${statusKind}`}>
                      {statusKind !== 'done' && (
                        <span
                          className={`sidechat-status-dot is-${statusKind}`}
                          aria-hidden="true"
                        />
                      )}
                      <span>{statusText}</span>
                    </span>
                  </span>
                )}
                <span className="sidechat-t3-line-title">
                  <span className="sidechat-t3-title">{sidechatDisplayTitle(session.title)}</span>
                  {!repoLabel && (
                    <span className={`sidechat-t3-status is-${statusKind}`}>
                      {statusKind !== 'done' && (
                        <span
                          className={`sidechat-status-dot is-${statusKind}`}
                          aria-hidden="true"
                        />
                      )}
                      <span>{statusText}</span>
                    </span>
                  )}
                </span>
                <span className="sidechat-t3-line3">
                  <span className="sidechat-t3-branch">{subLeft}</span>
                  {harnessIcon ? (
                    <img
                      className="sidechat-t3-provider-icon"
                      src={harnessIcon}
                      alt={harnessBadge ?? ''}
                      title={harnessBadge ?? ''}
                    />
                  ) : (
                    harnessBadge && <span className="sidechat-t3-provider">{harnessBadge}</span>
                  )}
                </span>
              </span>
            ) : (
              <span className="sidechat-t3-compact-row">
                {harnessIcon ? (
                  <img
                    className="sidechat-t3-provider-icon is-leading"
                    src={harnessIcon}
                    alt={harnessBadge ?? ''}
                    title={harnessBadge ?? ''}
                  />
                ) : statusKind === 'done' ? (
                  <span className="sidechat-status-dot is-done" aria-hidden="true" />
                ) : null}
                <span className="sidechat-t3-title">{sidechatDisplayTitle(session.title)}</span>
                <span className={`sidechat-t3-status is-${statusKind}`}>
                  {statusKind !== 'done' && (
                    <span className={`sidechat-status-dot is-${statusKind}`} aria-hidden="true" />
                  )}
                  <span>{statusText}</span>
                </span>
              </span>
            )}
          </button>
          <div className="sidechat-row-actions-group">
            {!session.archived &&
              session.status !== 'running' &&
              session.status !== 'attention' && (
                <button
                  type="button"
                  className="icon-button sidechat-row-settle"
                  aria-label={t(settled ? 'desktop.sidechats.undo' : 'desktop.sidechats.settle')}
                  data-ui-tooltip={settled ? t('desktop.sidechats.undo') : undefined}
                  onClick={() =>
                    saveSettledOverrides({
                      ...settledOverrides,
                      [session.conversationId]: !settled,
                    })
                  }
                >
                  <Icon name={settled ? 'reset' : 'check'} />
                </button>
              )}
            <button
              type="button"
              className="icon-button sidechat-row-actions"
              aria-label={t('desktop.sidechats.manageSession', {
                title: sidechatDisplayTitle(session.title),
              })}
              disabled={!canDrag}
              onClick={(event) =>
                setEdit({ kind: 'session', session, anchor: event.currentTarget })
              }
            >
              <Icon name="more" />
            </button>
          </div>
        </div>
      );
    });

  function section(
    kind: 'working' | 'settled',
    items: SidechatSummary[],
    open: boolean,
    setOpen: (value: boolean) => void,
  ) {
    if (!items.length) return null;
    const expanded = Boolean(needle) || open;
    const limit = kind === 'settled' && !needle ? settledLimit : items.length;
    const visible = expanded ? items.slice(0, limit) : [];
    const remaining = items.length - visible.length;
    const content = (
      <>
        {rows(visible)}
        {remaining > 0 && (
          <button
            type="button"
            className="sidechat-t3-worked-more"
            onClick={() => setSettledLimit((current) => current + 15)}
          >
            {t('desktop.sidechats.showMore', { count: remaining })}
          </button>
        )}
      </>
    );
    return (
      <div className="sidechat-t3-section">
        <button
          type="button"
          className="sidechat-t3-section-toggle"
          aria-expanded={expanded}
          disabled={Boolean(needle)}
          onClick={() => {
            if (kind === 'settled' && open) setSettledLimit(15);
            setOpen(!open);
          }}
        >
          {kind === 'working' && (
            <span className="sidechat-status-dot is-running" aria-hidden="true" />
          )}
          <span>{t(`desktop.sidechats.${kind}`)}</span>
          <span className="sidechat-t3-count">{items.length}</span>
          <Icon name="chevron" />
        </button>
        {expanded &&
          (kind === 'settled' ? (
            <div className="sidechat-t3-settled-list">{content}</div>
          ) : (
            content
          ))}
      </div>
    );
  }

  return (
    <>
      {!onOpenSearch && (
        <UiSearchField
          className="session-search"
          ariaLabel={t('desktop.sidechats.search')}
          placeholder={t('desktop.sidechats.search')}
          value={query}
          onChange={onQueryChange}
        />
      )}
      {children}
      <section className="sidechat-list" aria-label={t('settings.App.sideChats')}>
        <div
          className="sidechat-section-heading"
          data-drop-active={dropTarget === null || undefined}
          onDragOver={(event) => dragOver(event, null)}
          onDragLeave={dragLeave}
          onDrop={(event) => void drop(event, null)}
        >
          {showArchived ? (
            <button
              type="button"
              className="project-active-pill"
              onClick={() => setShowArchived(false)}
            >
              <span className="project-active-pill-name">{t('desktop.sidechats.showActive')}</span>
            </button>
          ) : selectedProject ? (
            <button
              type="button"
              className="project-active-pill"
              onClick={() => setProjectPickerOpen((v) => !v)}
            >
              <span
                className={`project-monogram tone-${projectTone(selectedProject.name)}`}
                aria-hidden="true"
              >
                {projectMonogram(selectedProject.name)}
              </span>
              <span className="project-active-pill-name">{selectedProject.name}</span>
              <span
                className="project-active-pill-clear"
                role="button"
                tabIndex={0}
                aria-label={t('desktop.sidechats.allProjects')}
                onClick={(event) => {
                  event.stopPropagation();
                  setSelectedProjectId(null);
                }}
              >
                ×
              </span>
            </button>
          ) : (
            <h2 className="session-section-title">{t('settings.App.sideChats')}</h2>
          )}
          {dragged && (
            <span className="sidechat-drop-hint">{t('desktop.sidechats.dropAtRoot')}</span>
          )}
          <div className="sidechat-heading-actions">
            {onOpenSearch && (
              <button
                type="button"
                className="icon-button project-switcher-trigger"
                aria-label={t('desktop.sidechats.search')}
                data-ui-tooltip={`${t('desktop.sidechats.search')} (⌘K)`}
                onClick={onOpenSearch}
              >
                <Icon name="search" />
              </button>
            )}
            <ProjectSwitcherPopover
              open={projectPickerOpen}
              onOpenChange={setProjectPickerOpen}
              disabled={!workspace}
              projects={projectItems}
              selectedProjectId={selectedProjectId}
              onSelectProject={(id) => {
                setShowArchived(false);
                setSelectedProjectId(id);
              }}
              onManageFolder={(folder, anchor) => setEdit({ kind: 'folder', folder, anchor })}
              manage={manage}
              onCreatedProject={(id) => {
                setShowArchived(false);
                setSelectedProjectId(id);
              }}
              archivedCount={workspace?.sessions.filter((s) => s.archived).length ?? 0}
              showArchived={showArchived}
              onToggleArchived={() => setShowArchived((value) => !value)}
            />
            <SidechatCreateMenu
              disabled={createDisabled}
              folderDisabled={!workspace}
              onCreateChat={(anchor) => {
                if (onNewSidechat) {
                  onNewSidechat({
                    projectId: selectedProjectId,
                    projectName: selectedProject?.name,
                    sources: workspace?.sources ?? [],
                  });
                  return;
                }
                void createChat(anchor);
              }}
              onCreateFolder={(anchor) =>
                setEdit({ kind: 'folder-create', id: crypto.randomUUID(), anchor })
              }
            />
          </div>
        </div>
        {(creating || moving || fork.busy) && (
          <p role="status">
            <LoadingLabel>{t('desktop.sidechats.saving')}</LoadingLabel>
          </p>
        )}
        {visibleError && (
          <FeedbackToast
            tone="danger"
            timeout={0}
            action={{
              children: t('desktop.sidechats.refreshList'),
              onPress: () => void refresh(),
            }}
          >
            {visibleError.message}
          </FeedbackToast>
        )}
        {showPendingOrigins && (
          <FeedbackToast
            timeout={0}
            action={{
              children: t('first.retry'),
              onPress: () => void refresh(),
            }}
          >
            {t('desktop.sidechats.pendingOrigins')}
          </FeedbackToast>
        )}
        {loading && (
          <p role="status">
            <LoadingLabel>{t('settings.App.loadingSessions')}</LoadingLabel>
          </p>
        )}
        {workspace && (
          <>
            {rows(activeItems)}
            {!showArchived && (
              <div
                className="sidechat-t3-footer-shelves"
                data-has-active={activeItems.length > 0 || workingItems.length > 0 || undefined}
              >
                {section('working', workingItems, workingOpen, setWorkingOpen)}
                {section('settled', settledItems, settledOpen, setSettledOpen)}
              </div>
            )}
            {showListEmptyState && (
              <UiEmptyState
                className={
                  emptyKind === 'chats'
                    ? 'sidechat-list-empty sidechat-list-welcome'
                    : 'sidechat-list-empty'
                }
                size="sm"
                media={<Icon name={emptyKind === 'search' ? 'search' : 'sidechats'} />}
                title={
                  emptyKind === 'chats' ? t('desktop.sidechats.welcomeTitle') : emptyCopy.title
                }
                description={
                  showRuntimePlaceholder
                    ? sidechatEmptyCopy('runtime').title
                    : emptyKind === 'chats'
                      ? t('desktop.sidechats.welcomeDescription')
                      : emptyCopy.description
                }
              >
                {emptyKind === 'chats' && (
                  <button
                    type="button"
                    className="button button--sm button--secondary ui-empty-action"
                    disabled={createDisabled}
                    onClick={(event) => void createChat(event.currentTarget)}
                  >
                    {t('settings.App.newSideChat')}
                  </button>
                )}
              </UiEmptyState>
            )}
            {showRuntimePlaceholder && !listEmpty && (
              <SidechatRuntimePlaceholder onConfigure={onConfigureRuntime} />
            )}
          </>
        )}
      </section>
      {fork.feedback}
      {menu && visible && (
        <SidechatMenu
          key={menu.session.conversationId}
          session={menu.session}
          point={menu.point}
          anchor={menu.anchor}
          close={() => setMenu(undefined)}
          manage={() => setEdit({ kind: 'session', session: menu.session, anchor: menu.anchor })}
          copy={() => void fork.create(menu.session.conversationId)}
        />
      )}
      {edit && (
        <SidechatEditor
          key={
            edit.kind +
            ('id' in edit
              ? edit.id
              : edit.kind === 'folder'
                ? edit.folder.id
                : edit.session.conversationId)
          }
          edit={edit}
          workspace={workspace}
          runtimeStatus={
            creating
              ? 'loading'
              : edit.kind === 'create' && edit.sources === undefined
                ? 'error'
                : 'loaded'
          }
          onRetry={() => {
            if (edit.kind === 'create') void createChat(edit.anchor, edit.id);
          }}
          onConfigureRuntime={() => {
            closeEditor();
            onConfigureRuntime();
          }}
          manage={manage}
          onClose={() => {
            closeEditor();
            void refresh();
          }}
          onCreate={async (profileId, id) => {
            const intent = navigationGuard.advance();
            created(await createSidechatDraft(client, profileId, id), intent);
          }}
        />
      )}
    </>
  );
}

function SidechatMenu({
  session,
  anchor,
  point,
  close,
  manage,
  copy,
}: {
  session: SidechatSummary;
  anchor: HTMLButtonElement;
  point: DOMRect;
  close(): void;
  manage(): void;
  copy(): void;
}) {
  return (
    <Popover.Root
      open
      onOpenChange={(open) => {
        if (!open) close();
      }}
    >
      <Popover.Anchor virtualRef={{ current: { getBoundingClientRect: () => point } }} />
      <Popover.Portal>
        <Popover.Content
          role="menu"
          className="sidechat-create-menu sidechat-context-menu"
          aria-label={sidechatDisplayTitle(session.title)}
          align="start"
          collisionPadding={8}
          onCloseAutoFocus={(event) => event.preventDefault()}
          onEscapeKeyDown={(event) => {
            event.stopPropagation();
            anchor.focus({ preventScroll: true });
          }}
          onKeyDown={(event) => {
            if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
            event.preventDefault();
            const buttons = Array.from(event.currentTarget.querySelectorAll('button'));
            const last =
              event.key === 'End' ||
              (event.key.startsWith('Arrow') && document.activeElement === buttons[0]);
            buttons.at(last ? -1 : 0)?.focus();
          }}
        >
          <button
            type="button"
            role="menuitem"
            onClick={() => {
              close();
              manage();
            }}
          >
            <Icon name="edit" />
            {t('desktop.sidechats.editChat')}
          </button>
          {session.canCopy && (
            <>
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  close();
                  copy();
                }}
              >
                <Icon name="copy" />
                {t('desktop.chat.copyCurrent')}
              </button>
              <p>{t('desktop.chat.forkDescription')}</p>
            </>
          )}
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
}

function SidechatEditor({
  edit,
  workspace,
  runtimeStatus,
  onRetry,
  onConfigureRuntime,
  manage,
  onClose,
  onCreate,
}: {
  edit: Edit;
  workspace: SidechatWorkspace | undefined;
  runtimeStatus: RuntimeStatus;
  onRetry(): void;
  onConfigureRuntime(): void;
  manage(command: SidechatCommand): Promise<void>;
  onClose(): void;
  onCreate(profileId: string, id: string): Promise<void>;
}) {
  const [name, setName] = useState(
    edit.kind === 'folder' ? edit.folder.name : edit.kind === 'session' ? edit.session.title : '',
  );
  const initialSources = edit.kind === 'create' ? (edit.sources ?? []) : [];
  const [missingModelProfiles, setMissingModelProfiles] = useState(new Set<string>());
  const needsPiModel =
    edit.kind === 'create' && (edit.needsPiModel || missingModelProfiles.size > 0);
  const [chosenProfileId, setProfileId] = useState(
    () => sidechatCreateSources(initialSources, 'loaded').profileId,
  );
  const { sources, profileId, canCreateChat } = sidechatCreateSources(
    initialSources.filter((source) => !missingModelProfiles.has(source.profileId)),
    runtimeStatus,
    chosenProfileId,
  );
  // A connected runtime that cannot start a side chat still exists, so reserve the
  // "install a CLI" guidance for when nothing is installed or connected at all.
  const anyAvailable = edit.kind === 'create' && edit.anyAvailable === true;
  const [folderId, setFolderId] = useState(
    edit.kind === 'session'
      ? (edit.session.folderId ?? '')
      : edit.kind === 'folder'
        ? (edit.folder.parentId ?? '')
        : '',
  );
  const folders = workspace?.folders ?? [];
  const foldersById = new Map(folders.map((folder) => [folder.id, folder]));
  const folderOptions = folders.flatMap((folder) => {
    const ancestors = folderAncestors(foldersById, folder.id);
    if (edit.kind === 'folder' && ancestors.some((ancestor) => ancestor.id === edit.folder.id))
      return [];
    return [
      {
        value: JSON.stringify(folder.id),
        label: ancestors
          .reverse()
          .map((ancestor) => ancestor.name)
          .join(' / '),
      },
    ];
  });
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const saveError =
    edit.kind === 'create' && edit.unconfirmed ? t('desktop.sidechats.createUnconfirmed') : error;
  const mounted = useRef(true);
  const submitting = useRef(false);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const title = t(
    edit.kind === 'create'
      ? 'desktop.sidechats.newChat'
      : edit.kind === 'folder-create'
        ? 'desktop.sidechats.newFolder'
        : edit.kind === 'folder'
          ? 'desktop.sidechats.editFolder'
          : 'desktop.sidechats.editChat',
  );

  async function run(action: () => Promise<void>) {
    if (submitting.current) return;
    submitting.current = true;
    setPending(true);
    setError('');
    try {
      await action();
      if (mounted.current) onClose();
    } catch (error) {
      if (!mounted.current) return;
      if (edit.kind === 'create' && isSidechatModelRequired(error))
        setMissingModelProfiles((current) => new Set([...current, profileId]));
      else setError(t('desktop.sidechats.saveUnconfirmed'));
    } finally {
      submitting.current = false;
      if (mounted.current) setPending(false);
    }
  }

  async function save() {
    if (pending || saveError || (edit.kind === 'create' && !canCreateChat)) return;
    return run(async () => {
      if (edit.kind === 'create') {
        await onCreate(profileId, edit.id);
      } else if (edit.kind === 'folder-create') {
        await manage({
          action: 'folder-create',
          folderId: edit.id,
          name,
          parentId: folderId || null,
        });
      } else if (edit.kind === 'folder') {
        if (name.trim() !== edit.folder.name)
          await manage({ action: 'folder-rename', folderId: edit.folder.id, name });
        if ((folderId || null) !== edit.folder.parentId)
          await manage({
            action: 'folder-move',
            folderId: edit.folder.id,
            parentId: folderId || null,
          });
      } else {
        if (name.trim() && name.trim() !== edit.session.title)
          await manage({ action: 'rename', conversationId: edit.session.conversationId, name });
        if ((folderId || null) !== edit.session.folderId)
          await manage({
            action: 'move',
            conversationId: edit.session.conversationId,
            folderId: folderId || null,
          });
      }
    });
  }

  const locked = pending || Boolean(saveError);
  const needsName = edit.kind !== 'session' || Boolean(edit.session.title);
  const submitDisabled =
    Boolean(saveError) || (edit.kind === 'create' ? !canCreateChat : needsName && !name.trim());

  return (
    <SettingsFormDialog
      className="sidechat-editor"
      title={title}
      returnFocusTo={edit.anchor}
      onClose={onClose}
      onSubmit={save}
      busy={pending}
      submitDisabled={submitDisabled}
      submitLabel={
        pending ? (
          <LoadingLabel>{t('desktop.sidechats.saving')}</LoadingLabel>
        ) : (
          t(
            edit.kind === 'create' || edit.kind === 'folder-create'
              ? 'desktop.sidechats.create'
              : 'desktop.sidechats.save',
          )
        )
      }
      leadingAction={
        edit.kind === 'folder' ? (
          <button
            type="button"
            className="pill danger sidechat-editor-remove"
            disabled={locked}
            onClick={() =>
              void run(() => manage({ action: 'folder-delete', folderId: edit.folder.id }))
            }
          >
            {t('desktop.sidechats.removeFolder')}
          </button>
        ) : edit.kind === 'session' ? (
          <button
            type="button"
            className="pill"
            disabled={locked}
            onClick={() =>
              void run(() =>
                manage({
                  action: 'archive',
                  conversationId: edit.session.conversationId,
                  archived: !edit.session.archived,
                }),
              )
            }
          >
            {t(edit.session.archived ? 'desktop.sidechats.restore' : 'desktop.sidechats.archive')}
          </button>
        ) : null
      }
    >
      {edit.kind === 'create' ? (
        runtimeStatus === 'loaded' && sources.length > 0 ? (
          <UiSelect
            label={t('desktop.sidechats.runtime')}
            value={profileId}
            onChange={setProfileId}
            disabled={locked}
            options={sources.map((source) => ({
              value: source.profileId,
              label:
                harnessLabel(source.kind) +
                (sources.filter((item) => item.kind === source.kind).length > 1
                  ? ' · ' + source.profileId
                  : ''),
            }))}
          />
        ) : (
          <>
            <label className="settings-form-field">
              {t('desktop.sidechats.runtime')}
              <Input
                variant="secondary"
                disabled
                value={t(
                  runtimeStatus === 'loading'
                    ? 'settings.harnessSettings.loading'
                    : runtimeStatus === 'error'
                      ? 'desktop.sidechats.loadFailed'
                      : needsPiModel
                        ? 'desktop.chat.noModels'
                        : anyAvailable
                          ? 'desktop.sidechats.runtimeNotSidechatReady'
                          : 'desktop.sidechats.noRuntime',
                )}
              />
            </label>
            {runtimeStatus === 'loaded' && (
              <div className="connection-hint">
                <p role="status">
                  {t(
                    needsPiModel
                      ? 'desktop.sidechats.configurePiModel'
                      : anyAvailable
                        ? 'desktop.sidechats.runtimeNotSidechatReadyHint'
                        : 'settings.harnessSettings.installACompatibleCliThen',
                  )}
                </p>
                <button type="button" className="pill" onClick={onConfigureRuntime}>
                  {t('desktop.sidechats.configureRuntime')}
                </button>
              </div>
            )}
            {runtimeStatus === 'error' && (
              <button type="button" className="pill" onClick={onRetry}>
                {t('first.retry')}
              </button>
            )}
          </>
        )
      ) : (
        <label className="settings-form-field">
          {t(
            edit.kind === 'session' ? 'desktop.sidechats.chatName' : 'desktop.sidechats.folderName',
          )}
          <Input
            variant="secondary"
            required={needsName}
            {...(edit.kind === 'session'
              ? { placeholder: t('desktop.chatTimeline.untitledSideChat') }
              : {})}
            maxLength={120}
            value={name}
            disabled={locked}
            onChange={(event) => setName(event.target.value)}
          />
        </label>
      )}
      {edit.kind !== 'create' && (
        <UiSelect
          label={t(
            edit.kind === 'session' ? 'desktop.sidechats.folder' : 'desktop.sidechats.parentFolder',
          )}
          value={JSON.stringify(folderId)}
          onChange={(value) => setFolderId(JSON.parse(value))}
          disabled={locked}
          options={[
            { value: JSON.stringify(''), label: t('desktop.sidechats.topLevel') },
            ...folderOptions,
          ]}
        />
      )}
      {edit.kind === 'folder' && (
        <p className="connection-hint">{t('desktop.sidechats.removeFolderHint')}</p>
      )}
      {saveError && <FeedbackToast tone="danger">{saveError}</FeedbackToast>}
      {edit.kind === 'create' && edit.unconfirmed && runtimeStatus !== 'loading' && (
        <button type="button" className="pill" onClick={onRetry}>
          {t('first.retry')}
        </button>
      )}
    </SettingsFormDialog>
  );
}
