import { FeedbackToast } from '../ui/result-toast.js';
import { hasSetup, presentation } from './desktop-presentation.js';
import {
  desktopBridge,
  installedWindows,
  windowsHost,
  windowsRequest,
} from '../host/desktop-bridge.js';
import {
  EgoLiteInstall,
  WindowsEgoLiteNotice,
  type EgoLiteStatusCache,
} from '../pages/harnesses/ego-lite-install.js';
import { ComputerUseAccessPanel } from '../pages/settings/computer-use-access.js';
import { AccountAvatar, accountDisplayName } from '../pages/accounts/account-avatar.js';
import { OverlayPresence } from '../ui/overlay-presence.js';
import { isModelUsagePage } from '../pages/models/model-usage-navigation.js';
import { LoadingLabel } from '../ui/loading.js';
import { SessionColumn } from './session-column.js';
import { NavigationIcon } from './navigation-icon.js';
import { AssistantStyleSettings } from '../pages/settings/assistant-style.js';
import { OnboardingGate, OnboardingCard } from '../pages/onboarding/onboarding.js';
import { onboardingKey, readOnboarding } from '../pages/onboarding/onboarding-state.js';
import { DeveloperTools } from '../pages/diagnostics/developer-tools.js';
import { updateUnread, type Unread } from './unread.js';
import { useLaunchContent } from './launch-content.js';
import { Sidechats } from '../pages/chat/sidechats.js';
import { NewSidechatPage } from '../pages/chat/new-sidechat-page.js';
import { ConversationSearchPalette } from '../pages/chat/conversation-search-palette.js';
import { createNavigationIntentGuard } from '../pages/chat/conversation-search.js';
import { UiTooltip } from '../ui/ui-tooltip.js';
import {
  SettingsDialog,
  settingsNavigation,
  isSettingsPage,
  normalizeSettingsPage,
} from '../pages/settings/settings.js';
import { DiagnosticsDialog } from '../pages/diagnostics/diagnostics.js';
import { StorageSpacePanel, useStorageSpace } from '../pages/settings/storage/storage-space.js';
import { chatPages, useScreenView } from '../host/analytics.js';
import { recordMonitoringView } from '../host/monitoring.js';
import { LanguageSettings } from '../pages/settings/language-settings.js';
import { connectThemes, useSelectedSkin } from './themes/desktop-theme.js';
import { isWorkbenchPagePreview } from './desktop-color-mode.js';
import { ThemePicker } from './themes/theme-picker.js';
import { AppearanceSettings } from '../pages/settings/appearance-settings.js';
import { MainChatCardContent, mainChatColorStyle } from '../pages/settings/main-chat-appearance.js';
import { desktopAgentName, desktopLanguage, t, useDesktopLanguage } from '../i18n/locale.js';
import { AutoDownloadUpdateSetting, BuildInfo } from '../pages/settings/build-info.js';
import { DesktopUpdateButton, DesktopUpdateProvider } from '../pages/settings/desktop-update.js';
import { appendDraftText, ConversationDrafts } from '../pages/chat/composer-draft.js';
import { ChatView, type AttentionNavigation, type MainDraftRequest } from '../pages/chat/chat.js';
import { SchedulesPanel } from '../pages/schedules/schedules.js';
import type { IdeaView } from '@hi-harness/contracts';
import {
  IdeaChoice,
  IdeaDialog,
  IdeasPanel,
  InspirationMenu,
  ideaGroupFor,
  ideaGroupOrder,
  ideaGroupTitle,
  ideaOpensDialog,
} from '../pages/ideas/ideas.js';
import {
  GoalUpdatesPanel,
  isNotFoundError,
  ProgressMarkdownBody,
  useGoalUpdates,
  useProgressOverlays,
  type ProgressFeedDelta,
} from '../pages/goals/goal-updates.js';
import { GoalTaskDetailPanel } from '../pages/goals/task-progress-timeline.js';
import { dataScopeKey } from '@hi-harness/contracts';
import { GoalRules, GoalTaskPreviewList, GoalTasks } from '../pages/goals/goal-detail.js';
import { ItemsPage } from '../pages/goals/items-page.js';
import { GoalActions, GoalPage } from '../pages/goals/goal-page.js';
import { GoalStatusChip } from '../pages/goals/goal-status-chip.js';
import { PartnerArchive } from '../pages/archive/partner-archive.js';
import { OutputRulesSettings } from '../pages/settings/output-rules-settings.js';
import { MultiDeviceAccessSettings } from '../pages/settings/multi-device-access.js';
import { MemorySettingsPage } from '../pages/memory/memory-settings.js';
import { useGoalPages, useGoalVersions } from '../pages/goals/goal-pages.js';
import { client, subscribeThemeChanges, runtimeConnection } from '../host/chat-client.js';
import type {
  Goal as FullGoal,
  GoalProgress,
  GoalSummary,
  GoalUpdateV2FeedItem,
  AccountSessionView,
  ChatSnapshot,
  Task,
} from '@hi-harness/contracts';
import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Drawer, Icon, SettingsDetailContext } from '../ui/components.js';
import { IngestionPanel } from '../pages/connections/ingestion.js';
import {
  ConnectionsPanel,
  useChannelAuthorization,
  useConnectorCliStatus,
  type ConnectionStatusCache,
} from '../pages/connections/connections.js';
import { AccountGate, AccountPanel, AccountMenu } from '../pages/accounts/accounts.js';
import { desktopIdentity } from '../host/account-client.js';
import { PluginsPanel } from '../pages/plugins/plugins.js';
import { usePluginUpdates } from '../pages/plugins/plugin-updates.js';
import { PetsPanel } from '../pages/pets/pets.js';
import { PetAvatar as Avatar } from '../pages/pets/pet-avatar.js';
import { SkillsPanel } from '../pages/skills/skills.js';
import { DecisionSettingsPanel } from '../pages/settings/decisions/decision-settings.js';
import { CodexIsolationSettings } from '../pages/harnesses/codex-isolation.js';
import {
  HarnessSettingsPanel,
  type CodexCliProgress,
} from '../pages/harnesses/harness-settings.js';
import { ModelUsagePanel } from '../pages/models/model-usage.js';
import { SettingsFormGroup, SettingsFormLabel } from '../pages/settings/settings-form-row.js';
import {
  composePluginUi,
  PluginSurface,
  PluginTabs,
  usePluginUi,
} from '../pages/plugins/plugin-ui.js';

const navigation = [
  ['chat', 'settings.App.mainChat', 'rail-chat'],
  ['ideas', 'settings.App.ideas', 'rail-ideas'],
  ['goals', 'settings.App.goals', 'goals'],
  ['updates', 'settings.App.progress', 'progress-feed'],
  ['todo', 'settings.App.tasks', 'rail-items'],
  ...settingsNavigation,
] as const;
type Page = string;
function normalizeAppPage(page: Page): Page {
  if (page === 'items') return 'updates';
  if (page === 'tasks') return 'todo';
  return normalizeSettingsPage(page);
}
type ChatTarget =
  | { kind: 'main' }
  | { kind: 'goal'; goalId: string; title: string }
  | {
      kind: 'history';
      snapshot: ChatSnapshot;
    }
  | {
      kind: 'new-sidechat';
      projectId: string | null;
      projectName?: string | undefined;
      sources: import('@hi-harness/contracts').SidechatWorkspace['sources'];
    };
const pageFromHash = (): Page => {
  const value = normalizeAppPage(location.hash.slice(1));
  return isModelUsagePage(value) ||
    navigation.some(([id]) => id === value) ||
    value === 'memory' ||
    /^[a-z][a-z0-9-]*:[a-z][a-z0-9-]*$/.test(value)
    ? value
    : 'chat';
};
interface InstalledDesktopStatus {
  warnings: string[];
  settingsAvailable: boolean;
  storageSpaceAvailable?: boolean;
  codexWarning?: string;
  codexRepairRequired?: boolean;
  codexCliProgress?: CodexCliProgress | null;
  codexIsolation?: boolean;
  codexArchiveAvailable?: boolean;
}

function useInstalledStatus(runtimeOpen: boolean) {
  const [status, setStatus] = useState<InstalledDesktopStatus>();
  const bridge = desktopBridge();
  useEffect(() => {
    if (!bridge) return;
    let active = true;
    let statusRequest = 0;
    let liveProgress: CodexCliProgress | null | undefined;
    const onProgress = (event: Event) => {
      const progress = (event as CustomEvent<CodexCliProgress | null>).detail;
      liveProgress = progress;
      setStatus((current) => current && { ...current, codexCliProgress: progress });
    };
    const refresh = () => {
      const request = ++statusRequest;
      void bridge.postMessage({ method: 'installedStatus', identity: desktopIdentity() }).then(
        (value) => {
          if (!active || request !== statusRequest) return;
          const snapshot = value as InstalledDesktopStatus;
          setStatus(
            liveProgress === undefined ? snapshot : { ...snapshot, codexCliProgress: liveProgress },
          );
        },
        () => {},
      );
    };
    window.addEventListener('hh-codex-cli-progress', onProgress);
    window.addEventListener('hh-codex-cli-applied', refresh);
    refresh();
    return () => {
      active = false;
      window.removeEventListener('hh-codex-cli-progress', onProgress);
      window.removeEventListener('hh-codex-cli-applied', refresh);
    };
  }, [bridge, runtimeOpen]);
  return status;
}

function InstalledStatus({
  warnings,
  codexWarning,
  onSettings,
  onCodexRepair,
}: {
  warnings: readonly string[];
  codexWarning: string | undefined;
  onSettings(): void;
  onCodexRepair: (() => void) | undefined;
}) {
  if (!warnings.length && !codexWarning) return null;
  return (
    <>
      {codexWarning && (
        <FeedbackToast
          blocking
          action={
            onCodexRepair
              ? { children: t('settings.App.viewCodexRepairOptions'), onPress: onCodexRepair }
              : undefined
          }
        >
          {codexWarning}
        </FeedbackToast>
      )}
      {warnings.map((warning) => {
        const message =
          warning === 'decision_token_missing'
            ? t('settings.App.proactiveFollowIsPausedAdd')
            : warning === 'runtime_profile_missing'
              ? t('settings.App.runtimeProfileMissing')
              : warning === 'runtime_configuration_unavailable'
                ? t('settings.App.executionOrDecisionSettingsAre')
                : '';
        return (
          message && (
            <FeedbackToast
              key={warning}
              blocking
              action={{ children: t('settings.App.openSettings'), onPress: onSettings }}
            >
              {message}
            </FeedbackToast>
          )
        );
      })}
    </>
  );
}
const fmtTime = (iso: string) => {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleString(desktopLanguage(), { hour12: false });
};
const goalTimelineTime = (value: string) =>
  new Date(value).toLocaleString(desktopLanguage(), {
    month: 'long',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });

function progressToFeedItem(item: GoalProgress, goalTitle: string): GoalUpdateV2FeedItem {
  const preview = (
    (item as { previewText?: string }).previewText ??
    (item.content.trim() === item.summary.trim() ? '' : item.content)
  ).trim();
  return {
    updateId: item.progressId,
    seq: 0,
    goalId: item.subject.id,
    goalTitle: item.subjectTitle ?? goalTitle,
    kind: item.kind ?? 'update',
    emoji: item.emoji ?? '📌',
    title: item.summary,
    preview,
    hasDetail: true,
    publishedAt: item.recordedAt,
    extraAttachmentCount: 0,
  };
}

function feedDeltaToGoalProgress(item: GoalUpdateV2FeedItem): GoalProgress & {
  previewText?: string;
} {
  return {
    progressId: item.updateId,
    seq: item.seq,
    subject: { type: 'goal', id: item.goalId },
    subjectTitle: item.goalTitle,
    summary: item.title,
    content: item.preview || item.title,
    previewText: item.preview,
    kind: item.kind,
    emoji: item.emoji,
    evidenceRefs: [],
    actor: { type: 'agent', id: '' },
    recordedAt: item.publishedAt,
  };
}

function mergeGoalProgressItems(
  current: readonly GoalProgress[],
  incoming: readonly GoalProgress[],
): GoalProgress[] {
  return [
    ...new Map([...current, ...incoming].map((item) => [item.progressId, item])).values(),
  ].sort((a, b) => {
    if (a.recordedAt !== b.recordedAt) return b.recordedAt < a.recordedAt ? -1 : 1;
    if (a.seq !== undefined && b.seq !== undefined) return b.seq - a.seq;
    if (a.progressId === b.progressId) return 0;
    return b.progressId < a.progressId ? -1 : 1;
  });
}

function GoalRuntimeDetail({
  versions,
  latestDelta,
  goalId,
  goalTitle,
  state,
  managing,
  onCloseManagement,
  activeTaskId,
  selectedTaskSnapshot,
  onSelectTask,
  onBackToGoal,
  onActiveTaskTitleChange,
  restoreTask,
}: {
  goalId: string;
  goalTitle: string;
  versions: ReturnType<typeof useGoalVersions>;
  latestDelta?: ProgressFeedDelta | undefined;
  state: GoalSummary['state'];
  managing: boolean;
  onCloseManagement(): void;
  activeTaskId: string;
  selectedTaskSnapshot?: Task | undefined;
  onSelectTask(task: Task, scrollTop: number): void;
  onBackToGoal(deleted?: boolean): void;
  onActiveTaskTitleChange(title: string): void;
  restoreTask?: { taskId: string; scrollTop: number; seq: number } | undefined;
}) {
  useDesktopLanguage();
  const [goal, setGoal] = useState<FullGoal>();
  const [failed, setFailed] = useState(false);
  const [fallbackDetailItem, setFallbackDetailItem] = useState<GoalProgress>();
  const [deletedNotice, setDeletedNotice] = useState(false);

  // Layer 1 goal-only progress state (tracks scopeApplied + hasLegacy + live incremental updates without page resets).
  const [progressItems, setProgressItems] = useState<GoalProgress[]>([]);
  const [progressCursor, setProgressCursor] = useState<string>();
  const [progressLoading, setProgressLoading] = useState(true);
  const [progressLoadingMore, setProgressLoadingMore] = useState(false);
  const [progressFailed, setProgressFailed] = useState(false);
  const [progressScopeApplied, setProgressScopeApplied] = useState<
    'all' | 'goal_only' | 'legacy_only' | undefined
  >('goal_only');
  const [hasLegacy, setHasLegacy] = useState(false);
  const [progressReloadTick, setProgressReloadTick] = useState(0);
  const progressReqSeqRef = useRef(0);
  const lastAppliedGoalDeltaSeqRef = useRef(0);

  // Pre-migration legacy archive (lazy-loaded on demand when hasLegacy === true).
  const [legacyOpen, setLegacyOpen] = useState(false);
  const [legacyItems, setLegacyItems] = useState<GoalProgress[]>([]);
  const [legacyCursor, setLegacyCursor] = useState<string>();
  const [legacyLoading, setLegacyLoading] = useState(false);
  const [legacyFailed, setLegacyFailed] = useState(false);
  const [legacyLoadedOnce, setLegacyLoadedOnce] = useState(false);

  const progressOverlays = useProgressOverlays({});

  useEffect(() => {
    let live = true;
    void client
      .goal(goalId)
      .then((next) => {
        if (live) {
          setGoal((prev) => (prev && prev.revision > next.revision ? prev : next));
          setFailed(false);
        }
      })
      .catch(() => {
        if (live) setFailed(true);
      });
    return () => {
      live = false;
    };
  }, [goalId, versions?.goalsVersion]);

  useEffect(() => {
    const seq = ++progressReqSeqRef.current;
    let live = true;
    lastAppliedGoalDeltaSeqRef.current = latestDelta?.seq ?? 0;
    setProgressItems([]);
    setProgressCursor(undefined);
    setProgressLoadingMore(false);
    setProgressScopeApplied(undefined);
    setProgressLoading(true);
    setProgressFailed(false);
    setLegacyOpen(false);
    setLegacyItems([]);
    setLegacyCursor(undefined);
    setLegacyLoadedOnce(false);
    setLegacyFailed(false);
    void client
      .progress(goalId, undefined, 20, 'goal_only')
      .then((page) => {
        if (!live || progressReqSeqRef.current !== seq) return;
        // Keep deltas received while the initial page was in flight.
        if (page.scopeApplied === 'goal_only') {
          setProgressItems((current) => mergeGoalProgressItems(current, page.items));
          setProgressCursor(page.nextCursor);
        } else {
          setProgressItems([]);
        }
        setProgressScopeApplied(page.scopeApplied);
        setHasLegacy(page.scopeApplied === 'goal_only' && Boolean(page.hasLegacy));
        setProgressLoading(false);
      })
      .catch(() => {
        if (!live || progressReqSeqRef.current !== seq) return;
        setProgressFailed(true);
        setProgressLoading(false);
      });
    return () => {
      live = false;
    };
  }, [goalId, progressReloadTick]);

  // Incrementally prepend new goal-overall progress without extra queries or pagination resets.
  useEffect(() => {
    if (!latestDelta || latestDelta.seq <= lastAppliedGoalDeltaSeqRef.current) return;
    lastAppliedGoalDeltaSeqRef.current = latestDelta.seq;
    if (!progressLoading && progressScopeApplied !== 'goal_only') return;
    const matching = latestDelta.items
      .filter((item) => item.goalId === goalId && !item.taskId)
      .map(feedDeltaToGoalProgress);
    if (matching.length === 0) return;
    setProgressItems((current) => mergeGoalProgressItems(current, matching));
  }, [latestDelta, goalId, progressLoading, progressScopeApplied]);

  const loadMoreProgress = useCallback(async () => {
    if (!progressCursor || progressLoadingMore) return;
    const seq = progressReqSeqRef.current;
    setProgressLoadingMore(true);
    try {
      const page = await client.progress(goalId, progressCursor, 20, 'goal_only');
      if (progressReqSeqRef.current !== seq) return;
      setProgressFailed(false);
      if (page.scopeApplied !== 'goal_only') {
        setProgressScopeApplied(page.scopeApplied);
        setProgressCursor(undefined);
        setHasLegacy(false);
        return;
      }
      setProgressItems((current) => mergeGoalProgressItems(current, page.items));
      setProgressCursor(page.nextCursor);
    } catch {
      if (progressReqSeqRef.current === seq) setProgressFailed(true);
    } finally {
      if (progressReqSeqRef.current === seq) setProgressLoadingMore(false);
    }
  }, [goalId, progressCursor, progressLoadingMore]);

  const loadLegacyHistory = useCallback(
    async (cursor?: string) => {
      if (legacyLoading) return;
      setLegacyLoading(true);
      setLegacyFailed(false);
      try {
        const page = await client.progress(goalId, cursor, 20, 'legacy_only');
        if (page.scopeApplied !== 'legacy_only') throw new Error('Unsupported legacy scope');
        setLegacyItems((current) =>
          cursor ? mergeGoalProgressItems(current, page.items) : [...page.items],
        );
        setLegacyCursor(page.nextCursor);
        setLegacyLoadedOnce(true);
      } catch {
        setLegacyFailed(true);
      } finally {
        setLegacyLoading(false);
      }
    },
    [goalId, legacyLoading],
  );

  const readTasks = useCallback((cursor?: string) => client.tasks(goalId, cursor, 20), [goalId]);
  const tasks = useGoalPages(readTasks, versions?.tasksVersion, true);
  const readCounts = useCallback(() => client.taskCounts(goalId), [goalId]);
  const counts = useGoalPages(readCounts, versions?.tasksVersion, true);

  // Single-task fallback guarantees Page-2 tasks survive tasksVersion reloads and external deletions return cleanly.
  const taskFromList = activeTaskId
    ? tasks.items.find((item) => item.taskId === activeTaskId)
    : undefined;
  const [singleTaskState, setSingleTaskState] = useState<{
    taskId: string;
    task?: Task;
    loading: boolean;
    error: string;
  }>({ taskId: '', loading: false, error: '' });
  const [singleTaskReloadTick, setSingleTaskReloadTick] = useState(0);
  const singleTaskSeqRef = useRef(0);

  useEffect(() => {
    if (!activeTaskId) {
      setSingleTaskState({ taskId: '', loading: false, error: '' });
      return;
    }
    setDeletedNotice(false);
    if (taskFromList) {
      setSingleTaskState({ taskId: activeTaskId, task: taskFromList, loading: false, error: '' });
      return;
    }
    // Wait until initial/reloaded tasks page settles before confirming absence with single-task GET.
    if (tasks.loading) return;
    const seq = ++singleTaskSeqRef.current;
    let live = true;
    setSingleTaskState((prev) => ({
      taskId: activeTaskId,
      ...(prev.taskId === activeTaskId && prev.task
        ? { task: prev.task }
        : selectedTaskSnapshot?.taskId === activeTaskId
          ? { task: selectedTaskSnapshot }
          : {}),
      loading: true,
      error: '',
    }));
    void client
      .task(activeTaskId)
      .then((loaded) => {
        if (!live || singleTaskSeqRef.current !== seq) return;
        if (loaded.goalId !== goalId) {
          setDeletedNotice(true);
          onBackToGoal(true);
          return;
        }
        setSingleTaskState({ taskId: activeTaskId, task: loaded, loading: false, error: '' });
      })
      .catch((err) => {
        if (!live || singleTaskSeqRef.current !== seq) return;
        if (isNotFoundError(err)) {
          setDeletedNotice(true);
          onBackToGoal(true);
          return;
        }
        setSingleTaskState((prev) => ({
          ...prev,
          taskId: activeTaskId,
          loading: false,
          error: t('desktop.task.loadDetailFailed'),
        }));
      });
    return () => {
      live = false;
    };
  }, [
    activeTaskId,
    taskFromList,
    tasks.loading,
    versions?.tasksVersion,
    singleTaskReloadTick,
    goalId,
    onBackToGoal,
    selectedTaskSnapshot,
  ]);

  const activeTask = activeTaskId
    ? (taskFromList ??
      (singleTaskState.taskId === activeTaskId ? singleTaskState.task : undefined) ??
      (selectedTaskSnapshot?.taskId === activeTaskId ? selectedTaskSnapshot : undefined))
    : undefined;

  useEffect(() => {
    if (activeTask) onActiveTaskTitleChange(activeTask.title);
  }, [activeTask?.title, onActiveTaskTitleChange]);

  const taskActions = {
    create: (input: Parameters<typeof client.createTask>[1]) => client.createTask(goalId, input),
    update: async (task: Task, patch: Parameters<typeof client.updateTask>[2]) => {
      try {
        return await client.updateTask(goalId, task.taskId, patch, task.revision);
      } catch (error) {
        if (error instanceof Error && error.message === 'conflict') {
          const latest = await client.task(task.taskId);
          tasks.setItems((current) =>
            current.map((row) =>
              row.taskId === latest.taskId && row.revision < latest.revision ? latest : row,
            ),
          );
          setSingleTaskState((prev) =>
            prev.taskId === latest.taskId ? { ...prev, task: latest, error: '' } : prev,
          );
        }
        throw error;
      }
    },
    remove: (task: Task) => client.deleteTask(goalId, task.taskId, task.revision),
  };

  function handleTaskChanged(result?: import('../pages/goals/goal-task-editor.js').TaskSaveResult) {
    if (result && 'status' in result && result.status === 'deleted') {
      tasks.reload();
      counts.reload();
      return;
    }
    if (result && 'revision' in result) {
      setSingleTaskState((prev) =>
        prev.taskId === result.taskId ? { ...prev, task: result, error: '' } : prev,
      );
    }
    if (
      !result ||
      !('revision' in result) ||
      !tasks.items.some((item) => item.taskId === result.taskId)
    ) {
      tasks.reload();
      counts.reload();
      return;
    }
    tasks.setItems((current) =>
      current.map((item) =>
        item.taskId === result.taskId && item.revision <= result.revision ? result : item,
      ),
    );
    counts.reload();
  }

  if (activeTaskId) {
    if (activeTask) {
      return (
        <GoalTaskDetailPanel
          key={activeTask.taskId}
          task={activeTask}
          tasks={tasks.items}
          goalTitle={goal?.title ?? goalTitle}
          actions={taskActions}
          latestDelta={latestDelta}
          refreshError={
            singleTaskState.taskId === activeTaskId && singleTaskState.error
              ? singleTaskState.error
              : undefined
          }
          onRetryRefresh={() => setSingleTaskReloadTick((n) => n + 1)}
          onChanged={handleTaskChanged}
          onBack={() => onBackToGoal(false)}
        />
      );
    }
    return (
      <div className="evidence">
        {singleTaskState.error ? (
          <div className="task-timeline-error-state" role="alert">
            <p className="update-feed-error">{singleTaskState.error}</p>
            <button
              type="button"
              className="update-load-more-btn"
              onClick={() => setSingleTaskReloadTick((n) => n + 1)}
            >
              {t('desktop.task.timelineRetry')}
            </button>
          </div>
        ) : (
          <LoadingLabel>{t('desktop.task.loadingDetail')}</LoadingLabel>
        )}
      </div>
    );
  }
  if (!goal)
    return (
      <div className="evidence">
        {failed ? (
          <FeedbackToast tone="danger">{t('settings.App.couldNotLoadGoalDetails')}</FeedbackToast>
        ) : (
          <LoadingLabel>{t('settings.App.loading')}</LoadingLabel>
        )}
      </div>
    );
  const list = (items: readonly string[]) => (
    <ul>
      {items.map((x, i) => (
        <li key={i}>{x}</li>
      ))}
    </ul>
  );
  const scopeUnsupported =
    !progressLoading && !progressFailed && progressScopeApplied !== 'goal_only';

  function openGoalProgressDetail(item: GoalProgress) {
    if (!item.legacy && progressScopeApplied === 'goal_only') {
      progressOverlays.openUpdate(progressToFeedItem(item, goal?.title ?? goalTitle));
    } else {
      setFallbackDetailItem(item);
    }
  }

  return (
    <>
      {deletedNotice && <FeedbackToast>{t('desktop.task.deletedNotice')}</FeedbackToast>}
      {(failed || progressFailed) && (
        <FeedbackToast tone="danger">{t('settings.App.couldNotRefreshShowingThe')}</FeedbackToast>
      )}
      <GoalTaskPreviewList
        tasks={tasks.items}
        counts={counts.loading || counts.failed ? undefined : counts.items}
        loading={tasks.loading}
        failed={tasks.failed}
        hasMore={Boolean(tasks.cursor)}
        onMore={tasks.more}
        onReload={tasks.reload}
        onSelectTask={onSelectTask}
        restoreTask={restoreTask}
      />
      <div className="goal-timeline-heading">
        <h3>{t('settings.App.activity')}</h3>
        <GoalStatusChip state={state} />
      </div>
      {scopeUnsupported && (
        <p className="goal-scope-notice" role="status">
          {t('desktop.goal.scopeUnsupportedNotice')}
        </p>
      )}
      {progressFailed && !progressCursor ? (
        <div className="task-timeline-error-state" role="alert">
          <button
            type="button"
            className="update-load-more-btn"
            onClick={() => setProgressReloadTick((n) => n + 1)}
          >
            {t('desktop.task.timelineRetry')}
          </button>
        </div>
      ) : null}
      {progressScopeApplied === 'goal_only' && (
        <ol className="goal-timeline">
          {progressItems.map((item) => {
            const preview = ((item as { previewText?: string }).previewText ?? item.content).trim();
            return (
              <li key={item.progressId} data-goal-progress-id={item.progressId}>
                <time dateTime={item.recordedAt}>{goalTimelineTime(item.recordedAt)}</time>
                <button type="button" onClick={() => openGoalProgressDetail(item)}>
                  <strong>
                    {item.summary}
                    {item.legacy && (
                      <span className="goal-legacy-badge">
                        {t('desktop.goal.legacyHistoryBadge')}
                      </span>
                    )}
                  </strong>
                  {preview && preview !== item.summary.trim() && <p>{preview}</p>}
                </button>
              </li>
            );
          })}
          {!progressCursor && (
            <li>
              <time dateTime={goal.createdAt}>{goalTimelineTime(goal.createdAt)}</time>
              <strong>{t('settings.App.goalCreated')}</strong>
              <p>{goal.description}</p>
            </li>
          )}
        </ol>
      )}
      {progressCursor && (
        <button
          type="button"
          className="pill"
          disabled={progressLoadingMore}
          onClick={() => void loadMoreProgress()}
        >
          {progressLoadingMore ? (
            <LoadingLabel>{t('desktop.action.loading')}</LoadingLabel>
          ) : progressFailed ? (
            t('desktop.task.timelineRetry')
          ) : (
            t('settings.refinement.loadMore')
          )}
        </button>
      )}
      {hasLegacy && (
        <section className="goal-legacy-section" aria-label={t('desktop.goal.legacyHistoryTitle')}>
          <button
            type="button"
            className="pill goal-legacy-toggle"
            aria-expanded={legacyOpen}
            onClick={() => {
              const next = !legacyOpen;
              setLegacyOpen(next);
              if (next && !legacyLoadedOnce && !legacyLoading) {
                void loadLegacyHistory();
              }
            }}
          >
            {legacyOpen ? t('desktop.goal.legacyHistoryHide') : t('desktop.goal.legacyHistoryShow')}
          </button>
          {legacyOpen && (
            <>
              <p className="goal-legacy-note">{t('desktop.goal.legacyHistoryNote')}</p>
              {legacyLoading && legacyItems.length === 0 ? (
                <p role="status">
                  <LoadingLabel>{t('desktop.goal.updatesLoading')}</LoadingLabel>
                </p>
              ) : legacyFailed && legacyItems.length === 0 ? (
                <div className="task-timeline-error-state" role="alert">
                  <p className="update-feed-error">{t('desktop.goal.legacyHistoryLoadFailed')}</p>
                  <button
                    type="button"
                    className="update-load-more-btn"
                    onClick={() => void loadLegacyHistory()}
                  >
                    {t('desktop.task.timelineRetry')}
                  </button>
                </div>
              ) : (
                <>
                  <ol className="goal-timeline" data-goal-legacy-timeline="true">
                    {legacyItems.map((item) => {
                      const preview = (
                        (item as { previewText?: string }).previewText ?? item.content
                      ).trim();
                      return (
                        <li key={item.progressId} data-legacy-progress-id={item.progressId}>
                          <time dateTime={item.recordedAt}>
                            {goalTimelineTime(item.recordedAt)}
                          </time>
                          <button type="button" onClick={() => setFallbackDetailItem(item)}>
                            <strong>
                              {item.summary}
                              <span className="goal-legacy-badge">
                                {t('desktop.goal.legacyHistoryBadge')}
                              </span>
                            </strong>
                            {preview && preview !== item.summary.trim() && <p>{preview}</p>}
                          </button>
                        </li>
                      );
                    })}
                  </ol>
                  {legacyCursor && (
                    <button
                      type="button"
                      className="pill"
                      disabled={legacyLoading}
                      onClick={() => void loadLegacyHistory(legacyCursor)}
                    >
                      {legacyLoading ? (
                        <LoadingLabel>{t('desktop.action.loading')}</LoadingLabel>
                      ) : (
                        t('settings.refinement.loadMore')
                      )}
                    </button>
                  )}
                </>
              )}
            </>
          )}
        </section>
      )}
      <OverlayPresence>
        {managing && (
          <Drawer
            title={t('settings.App.rulesTasksAndSchedules')}
            className="prd-dialog"
            onClose={onCloseManagement}
          >
            {goal.doneWhen.length > 0 && (
              <>
                <h3>{t('settings.App.completionCriteria')}</h3>
                {list(goal.doneWhen)}
              </>
            )}
            <GoalRules
              key={`rules:${goalId}`}
              goal={goal}
              save={client.updateGoalRule}
              add={client.addGoalRule}
              remove={client.deleteGoalRule}
              onSaved={(updated) =>
                setGoal((current) =>
                  current && current.revision > updated.revision ? current : updated,
                )
              }
            />
            <GoalTasks
              tasks={tasks.items}
              counts={counts.loading || counts.failed ? undefined : counts.items}
              actions={taskActions}
              onChanged={handleTaskChanged}
            />
            {tasks.failed && <button onClick={tasks.reload}>{t('desktop.items.reload')}</button>}
            {tasks.cursor && (
              <button className="pill" onClick={tasks.more}>
                {t('settings.refinement.loadMore')}
              </button>
            )}
            <h3>{t('settings.App.schedules')}</h3>
            <SchedulesPanel key={`schedules:${goalId}`} goalId={goalId} />
          </Drawer>
        )}
      </OverlayPresence>
      {progressOverlays.overlays}
      <OverlayPresence>
        {fallbackDetailItem && (
          <Drawer
            title={
              fallbackDetailItem.legacy
                ? `${t('settings.App.progressDetails')} · ${t('desktop.goal.legacyHistoryBadge')}`
                : t('settings.App.progressDetails')
            }
            className="prd-dialog"
            onClose={() => setFallbackDetailItem(undefined)}
          >
            <h2>{fallbackDetailItem.summary}</h2>
            <time className="progress-detail-time" dateTime={fallbackDetailItem.recordedAt}>
              {fmtTime(fallbackDetailItem.recordedAt)}
            </time>
            {fallbackDetailItem.content.trim() &&
              fallbackDetailItem.content.trim() !== fallbackDetailItem.summary.trim() && (
                <div className="progress-detail-content">
                  <ProgressMarkdownBody
                    progressId={fallbackDetailItem.progressId}
                    content={fallbackDetailItem.content}
                  />
                </div>
              )}
          </Drawer>
        )}
      </OverlayPresence>
    </>
  );
}

function GeneralSettingsAccount(
  props: Pick<
    React.ComponentProps<typeof AccountPanel>,
    'session' | 'onAccountChange' | 'onAgentChange'
  >,
) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <SettingsFormGroup className="settings-general-group settings-general-actions">
        <button type="button" className="settings-profile-link" onClick={() => setOpen(true)}>
          <AccountAvatar account={props.session.account} />
          <span>
            <SettingsFormLabel>
              {accountDisplayName(props.session.account.displayName)}
            </SettingsFormLabel>
            <small>{t('settings.general.account')}</small>
          </span>
          <Icon name="chevron" />
        </button>
      </SettingsFormGroup>
      {createPortal(
        <SettingsDetailContext.Provider value={null}>
          <OverlayPresence>
            {open && <AccountPanel {...props} onClose={() => setOpen(false)} />}
          </OverlayPresence>
        </SettingsDetailContext.Provider>,
        document.body,
      )}
    </>
  );
}

function GeneralSettingsFeedback() {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button type="button" className="settings-feedback-link" onClick={() => setOpen(true)}>
        <SettingsFormLabel>{t('settings.general.feedback')}</SettingsFormLabel>
        <Icon name="chevron" />
      </button>
      <OverlayPresence>
        {open && <DiagnosticsDialog onClose={() => setOpen(false)} />}
      </OverlayPresence>
    </>
  );
}

export function App() {
  useDesktopLanguage();
  return (
    <AccountGate>
      {(session, onUpdated) => (
        <DesktopUpdateProvider>
          <OnboardingGate key={onboardingKey(session)} session={session} onUpdated={onUpdated}>
            <RestoreDesktopChat session={session} />
          </OnboardingGate>
        </DesktopUpdateProvider>
      )}
    </AccountGate>
  );
}
function RestoreDesktopChat({ session }: { session: AccountSessionView }) {
  const [draft, setDraft] = useState<string | null>(
    installedWindows() && window.__hhHasMainDraft ? null : '',
  );
  const request = useRef<Promise<string | null> | null>(null);
  useEffect(() => {
    if (draft !== null) return;
    let active = true;
    request.current ??= windowsRequest('restoreMainDraft', desktopIdentity() ?? '');
    void request.current.then(
      (value) => {
        if (active) {
          delete window.__hhHasMainDraft;
          setDraft(value ?? '');
        }
      },
      () => {
        if (active) setDraft('');
      },
    );
    return () => {
      active = false;
    };
  }, [draft]);
  return draft === null ? null : <PersonalAgentApp session={session} restoredDraft={draft} />;
}

function PersonalAgentApp({
  session,
  restoredDraft,
}: {
  session: AccountSessionView;
  restoredDraft: string;
}) {
  const [showOnboarding, setShowOnboarding] = useState(
    () => readOnboarding(localStorage, onboardingKey(session)) === 'guide',
  );
  const [agent, setAgent] = useState(session.agent);
  // Keep writes ordered even when the archive is closed and reopened during a rename.
  const archiveRename = useRef(Promise.resolve());
  function saveArchiveName(name: string) {
    const save = archiveRename.current.then(async () => {
      setAgent(await client.renameAgent(agent.agentId, name));
    });
    archiveRename.current = save.catch(() => {});
    return save;
  }

  const agentName = desktopAgentName(agent);
  const [mainGreeting, setMainGreeting] = useState(0);
  const [mainReplyPreview, setMainReplyPreview] = useState('');
  const selectedSkin = useSelectedSkin();
  const mainChatColor = selectedSkin.theme.appearance?.mainChatCardColor ?? 'default';
  const themeScope = JSON.stringify([session.account.tenantId, session.account.accountId]);
  useEffect(() => {
    if (!isWorkbenchPagePreview())
      return connectThemes({ client, subscribeThemeChanges, runtimeConnection });
  }, [themeScope]);
  const mainChatPreview = mainReplyPreview || t('chat.greeting', { agent: agentName });
  const mainChatLabel = t('settings.App.chatWithAgent', { agent: agentName });
  const [account, setAccount] = useState(session.account);
  useEffect(() => {
    const avatarDataUrl = session.account.avatarDataUrl;
    if (avatarDataUrl)
      setAccount((current) => (current.avatarDataUrl ? current : { ...current, avatarDataUrl }));
  }, [session.account.avatarDataUrl]);
  const [harnessRevision, setHarnessRevision] = useState(0);
  const [defaultConnectionRevision, setDefaultConnectionRevision] = useState(0);
  const scope = {
    tenantId: account.tenantId,
    accountId: account.accountId,
    agentId: agent.agentId,
  };
  const channelAuthorization = useChannelAuthorization();
  const connectionScope = JSON.stringify([
    account.tenantId,
    account.accountId,
    agent.agentId,
    desktopIdentity(),
  ]);
  const pluginUpdates = usePluginUpdates(connectionScope);
  const connectorCli = useConnectorCliStatus(
    hasSetup(account.providerId) ? connectionScope : undefined,
  );
  const desktopSettingsCache = useMemo<ConnectionStatusCache & EgoLiteStatusCache>(
    () => ({}),
    [connectionScope],
  );
  const versions = useGoalVersions(connectionScope);
  const readGoals = useCallback((cursor?: string) => client.goals(cursor, 20), [connectionScope]);
  const goalPage = useGoalPages(readGoals, versions?.goalsVersion);
  const { items: goals, setItems: setGoals } = goalPage;
  const goalsError = goalPage.failed ? t('settings.App.couldNotLoadGoalsReconnecting') : '';
  const [goalActionError, setGoalActionError] = useState('');
  const [goalUpdating, setGoalUpdating] = useState(false);
  const goalUpdatePending = useRef(false);
  const goalsLoaded = !goalPage.loading;
  const [selectedPage, setPage] = useState<Page>(() => {
    const initialPage = pageFromHash();
    return initialPage === 'memory' || isSettingsPage(initialPage) ? 'chat' : initialPage;
  });
  const [archiveRequest, setArchiveRequest] = useState(() =>
    pageFromHash() === 'memory' ? { id: 1, manage: true } : undefined,
  );
  const [settingsPage, setSettingsPage] = useState<string | null>(() =>
    isSettingsPage(pageFromHash()) ? pageFromHash() : null,
  );
  const installedStatus = useInstalledStatus(settingsPage === 'runtime');
  const storageSpaceAvailable =
    installedWindows() || installedStatus?.storageSpaceAvailable === true;
  const showStorageSpace = settingsPage === 'storage-space' && storageSpaceAvailable;
  const storageSpace = useStorageSpace(showStorageSpace);
  const [openCodexRepair, setOpenCodexRepair] = useState(false);
  const [settingsDetailHost, setSettingsDetailHost] = useState<HTMLDivElement | null>(null);
  const settingsNavigationFrame = { host: settingsDetailHost, closeSettings };
  const ui = usePluginUi();
  const [startupReadyMs, setStartupReadyMs] = useState<number>();
  const [chatStartupReady, setChatStartupReady] = useState(false);
  const [chatContentReady, setChatContentReady] = useState(false);
  const [railAvatarReady, setRailAvatarReady] = useState(false);
  const [mountedStartupPlugins, setMountedStartupPlugins] = useState<ReadonlySet<string>>(
    new Set(),
  );
  const startupReadyReported = useRef(false);
  const startupGates = useRef({
    avatar: undefined as number | undefined,
    chat: undefined as number | undefined,
    plugins: undefined as number | undefined,
  });
  const reporter = presentation?.startup;
  const workbenchEnabled = ui.items.some(
    (item) => item.pluginId === presentation?.workbenchPluginId,
  );
  const recommendations = composePluginUi(
    'chat.recommendations',
    'slot',
    [],
    ui.items,
    desktopLanguage(),
  );
  const startupPluginsReady =
    ui.ready &&
    recommendations.errors.length === 0 &&
    recommendations.items.every(
      (item) => !item.plugin || mountedStartupPlugins.has(item.id + item.plugin.activationId),
    );
  const startsOnChat = useRef(!isSettingsPage(pageFromHash()) && pageFromHash() === 'chat').current;
  const startupReady = startsOnChat && chatStartupReady && railAvatarReady && startupPluginsReady;
  useLaunchContent(true);
  useEffect(() => {
    const now = Math.round(performance.now());
    const gates = startupGates.current;
    gates.avatar = railAvatarReady ? (gates.avatar ?? now) : undefined;
    gates.chat = chatStartupReady ? (gates.chat ?? now) : undefined;
    gates.plugins = startupPluginsReady ? (gates.plugins ?? now) : undefined;
  }, [railAvatarReady, chatStartupReady, startupPluginsReady]);
  useEffect(() => {
    const native = desktopBridge();
    if (!native) return;
    const frame = requestAnimationFrame(() => {
      void native
        .postMessage({ method: 'desktopFirstPaint', identity: desktopIdentity() })
        .catch(() => {});
    });
    return () => cancelAnimationFrame(frame);
  }, []);
  useEffect(() => {
    if (!startupReady) return;
    const native = desktopBridge();
    if (!native) return;
    let cancelled = false;
    let frame = 0;
    let afterPaint = 0;
    // The DOM is committed and assets have loaded. Wait for paint after the window
    // is visible so WebKit cannot throttle the frame callbacks of a transparent window.
    void native
      .postMessage({ method: 'launchContentReady' })
      .then(() => {
        if (cancelled) return;
        frame = requestAnimationFrame(() => {
          afterPaint = requestAnimationFrame(() => {
            const composer = document.querySelector('.reference-composer');
            if (composer?.getClientRects().length) {
              void native
                .postMessage({
                  method: 'desktopStartupComposerPainted',
                  identity: desktopIdentity(),
                })
                .catch(() => {});
            }
            void native
              .postMessage({
                method: 'desktopStartupReady',
                identity: desktopIdentity(),
                gates: {
                  avatar: startupGates.current.avatar ?? -1,
                  chat: startupGates.current.chat ?? -1,
                  plugins: startupGates.current.plugins ?? -1,
                },
              })
              .then((duration) => {
                if (typeof duration === 'number') setStartupReadyMs(duration);
              })
              .catch(() => console.warn('无法读取 App 启动耗时'));
          });
        });
      })
      .catch(() => console.warn('无法显示 App 主窗口'));
    return () => {
      cancelled = true;
      cancelAnimationFrame(frame);
      cancelAnimationFrame(afterPaint);
    };
  }, [startupReady]);
  useEffect(() => {
    if (
      startupReadyReported.current ||
      startupReadyMs === undefined ||
      !reporter ||
      !workbenchEnabled
    )
      return;
    startupReadyReported.current = true;
    void reporter
      .reportReady(client, startupReadyMs)
      .catch(() => console.warn('App 启动耗时上报失败'));
  }, [startupReadyMs, workbenchEnabled, reporter]);
  const startupReported = useRef(false);
  useEffect(() => {
    if (
      startupReported.current ||
      !reporter ||
      !workbenchEnabled ||
      (startsOnChat && desktopBridge() && startupReadyMs === undefined)
    )
      return;
    // 每次页面启动只尝试一次；导航、插件刷新与 StrictMode 重执行不重复上报。
    startupReported.current = true;
    let conversation: ReturnType<typeof client.mainConversation> | undefined;
    const mainConversation = () => (conversation ??= client.mainConversation());
    void reporter
      .reportPage({
        mainConversation,
        profiles: async () => {
          const { runtimeProfileId } = await mainConversation();
          return runtimeProfileId ? client.profiles(undefined, true, runtimeProfileId) : [];
        },
        pluginRequest: client.pluginRequest,
      })
      .catch(() => {
        console.warn('页面启动埋点上报失败');
      });
  }, [startsOnChat, startupReadyMs, workbenchEnabled, reporter]);
  const pages = composePluginUi(
    'app.navigation',
    'page',
    navigation.map(([id, label], order) => {
      return {
        id,
        label: t(label),
        order,
        replaceable: ['connections', 'activity', 'about', 'appearance'].includes(id),
      };
    }),
    ui.items,
    desktopLanguage(),
  );
  const tabs = composePluginUi(
    'connections.tabs',
    'slot',
    [{ id: 'core.sources', label: t('settings.App.sources'), order: 0, replaceable: true }],
    ui.items,
    desktopLanguage(),
  );
  const page = pages.items.some((item) => item.id === selectedPage) ? selectedPage : 'chat';
  const [chatsResizing, setChatsResizing] = useState(false);
  const sessionToggleRef = useRef<HTMLButtonElement>(null);
  const sessionDrawerRef = useRef<HTMLElement>(null);
  const [chatsPinned, setChatsPinned] = useState(
    () => localStorage.getItem('hh.sessionListPinned') === 'true',
  );
  // A late session load must use the current pin, not the value captured when it started.
  const [drawerOverride, setDrawerOverride] = useState<boolean>();
  const showChatSessions = page === 'chat' && ((drawerOverride ?? chatsPinned) || chatsResizing);
  function handleSessionEscape(event: React.KeyboardEvent<HTMLElement>) {
    if (event.key !== 'Escape' || event.defaultPrevented || !showChatSessions) return;
    event.preventDefault();
    setDrawerOverride(false);
    sessionToggleRef.current?.focus();
  }
  function setSessionPinned(pinned: boolean) {
    localStorage.setItem('hh.sessionListPinned', String(pinned));
    setChatsPinned(pinned);
    if (!pinned) setDrawerOverride(showChatSessions);
    if (pinned) {
      show('chat');
      setMainChatOpened(true);
    }
  }

  const [unread, setUnread] = useState<Unread>({
    main: false,
    goalIds: [],
  });
  const hasUnread = unread.main || unread.goalIds.length > 0;
  const goalUpdates = useGoalUpdates(scope, page === 'updates');
  const [modelSettingsContainer, setModelSettingsContainer] = useState<HTMLDivElement | null>(null);
  const [modelSettingsRevision, setModelSettingsRevision] = useState(0);
  useEffect(() => {
    const refresh = () => setModelSettingsRevision((value) => value + 1);
    window.addEventListener('hh-codex-cli-applied', refresh);
    return () => window.removeEventListener('hh-codex-cli-applied', refresh);
  }, []);
  const [runtimeSettingsContainer, setRuntimeSettingsContainer] = useState<HTMLDivElement | null>(
    null,
  );
  const [runtimeCountSlot, setRuntimeCountSlot] = useState<HTMLSpanElement | null>(null);
  const [selectedId, setSelectedId] = useState('');
  const [goalManaging, setGoalManaging] = useState(false);
  const [selectedGoalTask, setSelectedGoalTask] = useState<{
    taskId: string;
    title: string;
    scrollTop: number;
    snapshot: Task;
  }>();
  const [restoreGoalTask, setRestoreGoalTask] = useState<{
    taskId: string;
    scrollTop: number;
    seq: number;
  }>();
  const [selection, setSelectedIdea] = useState<IdeaView>();
  const [pendingIdeaKey, setPendingIdeaKey] = useState('');
  const [ideaStartError, setIdeaStartError] = useState('');
  const ideaStartSeq = useRef(0);
  const selectedIdea = ui.ideas.find(
    (idea) =>
      idea.pluginId === selection?.pluginId &&
      idea.id === selection.id &&
      idea.activationId === selection.activationId,
  );
  const manualGoal = ui.ideas.find(
    (idea) => idea.placements.includes('create') && idea.form === 'goal',
  );
  const [endingGoalId, setEndingGoalId] = useState('');
  const [composerDrafts] = useState(() => new ConversationDrafts());
  const [mainDraft, setMainDraft] = useState<MainDraftRequest | undefined>(() =>
    restoredDraft ? { text: restoredDraft } : undefined,
  );
  const [additions, setAdditions] = useState<{ goalId: string | null; text: string }[]>([]);
  function consumeAddition(addition: { text: string }) {
    setAdditions((pending) => pending.filter((item) => item !== addition));
  }
  const mainMessageListeners = useRef(new Set<() => void>());
  const [runtimeTraceOpen, setRuntimeTraceOpen] = useState(false);
  useEffect(() => {
    const toggle = (event: KeyboardEvent) => {
      if (
        (event.metaKey || event.ctrlKey) &&
        event.shiftKey &&
        event.key.toLowerCase() === 'p' &&
        !event.repeat
      ) {
        event.preventDefault();
        const native = window.webkit?.messageHandlers?.hh;
        if (native) void native.postMessage({ method: 'toggleDeveloperTools' }).catch(() => {});
        else setRuntimeTraceOpen((open) => !open);
      }
    };
    window.addEventListener('keydown', toggle);
    return () => window.removeEventListener('keydown', toggle);
  }, []);
  const [mainChatOpened, setMainChatOpened] = useState(page === 'chat');
  const [chatTarget, setChatTarget] = useState<ChatTarget>({ kind: 'main' });
  const navigationGuard = useRef(createNavigationIntentGuard());
  const navigateChatTarget = (target: ChatTarget) => {
    navigationGuard.current.advance();
    setChatTarget(target);
  };
  useEffect(() => {
    const onOpenSidechat = (event: Event) => {
      const snapshot = (event as CustomEvent<ChatSnapshot>).detail;
      if (!snapshot) return;
      navigateChatTarget({ kind: 'history', snapshot });
      setPage('chat');
    };
    window.addEventListener('hh-open-sidechat', onOpenSidechat);
    return () => window.removeEventListener('hh-open-sidechat', onOpenSidechat);
  }, []);
  const configuringGoalModel = page === 'chat' && chatTarget.kind === 'goal';
  const mainChatRequired =
    mainChatOpened ||
    settingsPage === 'runtime' ||
    (settingsPage === 'models' && !configuringGoalModel);

  const [itemsOpened, setItemsOpened] = useState(page === 'todo');
  const currentChatTarget = useRef(chatTarget);
  currentChatTarget.current = chatTarget;
  const [searchPaletteOpen, setSearchPaletteOpen] = useState(false);
  useEffect(() => {
    const onShortcut = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && !event.shiftKey && event.key.toLowerCase() === 'k') {
        event.preventDefault();
        setSearchPaletteOpen((open) => !open);
      }
    };
    window.addEventListener('keydown', onShortcut);
    return () => window.removeEventListener('keydown', onShortcut);
  }, []);
  const [sessionQuery, setSessionQuery] = useState('');
  const scopeKey = dataScopeKey(scope);
  useEffect(() => {
    setSelectedGoalTask(undefined);
    setRestoreGoalTask(undefined);
  }, [scopeKey, selectedId]);
  const [attention, setAttention] = useState<AttentionNavigation>();
  const [attentionOpenError, setAttentionOpenError] = useState('');
  const attentionVersion = useRef(0);
  type Delivery = { identity: string; deliveryId: string };
  const pendingDelivery = useRef<Delivery | undefined>(undefined);
  const [handledDelivery, setHandledDelivery] = useState<Delivery>();
  // A navigation can also supersede a pending lookup. Acknowledge only after
  // React commits the destination (or the terminal error) to this page.
  function finishNavigation() {
    attentionVersion.current++;
    if (pendingDelivery.current) {
      setHandledDelivery(pendingDelivery.current);
      pendingDelivery.current = undefined;
    }
  }
  useEffect(() => {
    if (!handledDelivery || handledDelivery.identity !== desktopIdentity()) return;
    void desktopBridge()
      ?.postMessage({ method: 'companionNavigationHandled', ...handledDelivery })
      .catch(() => {});
  }, [handledDelivery]);
  const clearAttention = useCallback((target: AttentionNavigation) => {
    setAttention((current) => (current === target ? undefined : current));
  }, []);
  const attentionProps = { attention, onAttentionHandled: clearAttention };
  const chatGoalId = chatTarget.kind === 'goal' ? chatTarget.goalId : '';
  const [extraGoals, setExtraGoals] = useState<readonly GoalSummary[]>([]);
  const missingGoals = useMemo(
    () =>
      [...new Set([selectedId, endingGoalId, chatGoalId, ...unread.goalIds])].filter(
        (id) => id && !goals.some((goal) => goal.goalId === id),
      ),
    [selectedId, endingGoalId, chatGoalId, unread.goalIds, goals],
  );
  useEffect(() => {
    let live = true;
    void Promise.allSettled(missingGoals.map((id) => client.goal(id))).then((results) => {
      if (!live) return;
      setExtraGoals((previous) =>
        results.flatMap((r, i) =>
          r.status === 'fulfilled'
            ? [r.value]
            : /not_found|404/.test(String(r.reason))
              ? []
              : previous.filter((g) => g.goalId === missingGoals[i]),
        ),
      );
      const index = missingGoals.indexOf(selectedId);
      if (index >= 0 && results[index]?.status === 'rejected') {
        setGoalActionError(t('settings.App.couldNotLoadGoalDetails'));
      }
    });
    return () => {
      live = false;
    };
  }, [missingGoals, versions?.goalsVersion, selectedId]);
  const navigationGoals = [
    ...goals,
    ...extraGoals.filter((goal) => missingGoals.includes(goal.goalId)),
  ];
  const sidebarGoals = navigationGoals.filter(
    (goal) =>
      unread.goalIds.includes(goal.goalId) ||
      (goal.state !== 'achieved' && goal.state !== 'cancelled' && goal.state !== 'paused'),
  );
  const selectedGoal = navigationGoals.find((g) => g.goalId === selectedId);
  const endingGoal = navigationGoals.find((g) => g.goalId === endingGoalId);
  const chatGoal = navigationGoals.find((g) => g.goalId === chatGoalId);
  const screen =
    settingsPage ??
    (page === 'chat'
      ? chatPages[chatTarget.kind === 'new-sidechat' ? 'history' : chatTarget.kind]
      : page);
  useScreenView(
    screen.includes(':') ? 'settings_plugin' : screen,
    !settingsPage && page === 'chat' && chatTarget.kind !== 'main'
      ? screen +
          ':' +
          (chatTarget.kind === 'goal'
            ? chatTarget.goalId
            : chatTarget.kind === 'new-sidechat'
              ? 'new'
              : chatTarget.snapshot.conversationId)
      : screen,
  );
  useEffect(() => {
    recordMonitoringView(
      settingsPage ?? page,
      chatTarget.kind === 'goal' && page === 'chat' ? chatTarget.goalId : selectedId || undefined,
    );
  }, [
    page,
    settingsPage,
    selectedId,
    chatTarget.kind,
    chatTarget.kind === 'goal' ? chatTarget.goalId : undefined,
    scope.accountId,
    scope.agentId,
  ]);

  function show(next: Page) {
    if (next !== 'chat') navigationGuard.current.advance();
    if (!chatsPinned && sessionDrawerRef.current?.contains(document.activeElement)) {
      sessionToggleRef.current?.focus();
    }
    finishNavigation();
    setAttention(undefined);
    setAttentionOpenError('');
    setSettingsPage(null);
    setPage(next);
    if (next === 'todo') setItemsOpened(true);
    history.replaceState(null, '', '#' + next);
    setDrawerOverride(undefined);
    setSelectedId('');
  }
  function navigate(next: Page, message?: string, submit = true, contextText?: string) {
    if (!/^[a-z][a-z0-9-]*(?::[a-z][a-z0-9-]*)?$/.test(next)) return;
    next = normalizeAppPage(next);
    setOpenCodexRepair(false);
    if (next === 'memory') {
      navigate('chat');
      setArchiveRequest((last) => ({ id: (last?.id ?? 0) + 1, manage: true }));
      return;
    }
    if (isSettingsPage(next)) {
      finishNavigation();
      setAttention(undefined);
      setAttentionOpenError('');
      if (next === 'runtime' || (next === 'models' && !configuringGoalModel))
        setMainChatOpened(true);
      setSettingsPage(next);
      setDrawerOverride(undefined);
      history.replaceState(null, '', '#' + next);
      return;
    }
    if (next === 'chat') {
      if (message?.trim()) {
        const submitId = submit ? crypto.randomUUID() : undefined;
        setMainDraft((previous) => {
          // Multiple actions compose one draft for the user to review and send.
          if (previous && !previous.conversationId)
            return {
              ...previous,
              submitId: undefined,
              text: appendDraftText(previous.text, message),
              contextText: appendDraftText(previous.contextText ?? '', contextText ?? ''),
            };
          return { text: message, submitId, contextText };
        });
      }
      navigateChatTarget({ kind: 'main' });
      setMainChatOpened(true);
    }
    show(next);
  }
  function closeSettings() {
    setOpenCodexRepair(false);
    setSettingsPage(null);
    history.replaceState(null, '', '#' + page);
  }
  function composeMainDraft(text: string) {
    navigate('chat');
    setAdditions((pending) => [...pending, { goalId: null, text }]);
  }
  function composeItemDraft(text: string, goalId: string | null) {
    if (goalId === null) {
      composeMainDraft(text);
      return;
    }
    const title =
      goals.find((goal) => goal.goalId === goalId)?.title ?? t('settings.App.goalSession');
    openGoalChat({ goalId, title }, text);
  }
  function featureOptions(target: string) {
    const { items, errors } = composePluginUi(target, 'slot', [], ui.items, desktopLanguage());
    return (
      <>
        {errors.map((error) => (
          <FeedbackToast tone="danger" key={error}>
            {error}
          </FeedbackToast>
        ))}
        {items.map((item) => (
          <PluginSurface
            key={item.id + item.plugin!.activationId}
            item={item}
            session={{ account, agent }}
            navigate={navigate}
            onOpenGoal={(goalId, title) => openGoalChat({ goalId, title })}
          />
        ))}
      </>
    );
  }
  async function activateIdea(idea: IdeaView, close?: () => void) {
    setIdeaStartError('');
    if (idea.action?.kind === 'navigate') {
      close?.();
      navigate(idea.action.target);
      return;
    }
    if (ideaOpensDialog(idea)) {
      close?.();
      setSelectedIdea(idea);
      return;
    }
    const key = idea.pluginId + ':' + idea.id + ':' + idea.activationId;
    if (pendingIdeaKey) return;
    const seq = ++ideaStartSeq.current;
    setPendingIdeaKey(key);
    try {
      const result = await client.startIdea(idea, crypto.randomUUID(), {}, desktopLanguage());
      if (seq !== ideaStartSeq.current) return;
      if (!('draft' in result)) throw new Error('Expected editable draft');
      close?.();
      composeMainDraft(result.draft);
    } catch {
      if (seq === ideaStartSeq.current) setIdeaStartError(t('desktop.ideas.draftUnavailable'));
    } finally {
      if (seq === ideaStartSeq.current) setPendingIdeaKey('');
    }
  }
  function sortedIdeas(placement: 'ideas' | 'inspiration' | 'starters') {
    return ui.ideas
      .filter((idea) => idea.placements.includes(placement))
      .sort(
        (a, b) =>
          a.order - b.order || a.pluginId.localeCompare(b.pluginId) || a.id.localeCompare(b.id),
      );
  }
  function renderIdeaItem(
    idea: IdeaView,
    placement: 'ideas' | 'inspiration' | 'starters',
    selectors: ReturnType<typeof composePluginUi>['items'],
    close?: () => void,
  ) {
    const key = idea.pluginId + ':' + idea.id + ':' + idea.activationId;
    if (idea.selector) {
      const item = selectors.find(
        (s) => s.plugin?.pluginId === idea.pluginId && s.contributionId === idea.selector,
      );
      return (
        item && (
          <PluginSurface
            key={key}
            item={item}
            idea={idea}
            placement={placement}
            session={{ account, agent }}
            navigate={navigate}
            onOpenGoal={(goalId, title) => openGoalChat({ goalId, title })}
          />
        )
      );
    }
    return (
      <IdeaChoice
        key={key}
        idea={idea}
        placement={placement}
        agentName={agentName}
        busy={pendingIdeaKey === key}
        onChoose={() => void activateIdea(idea, close)}
      />
    );
  }
  function groupedIdeaSections(placement: 'ideas' | 'inspiration', close?: () => void) {
    const locale = desktopLanguage();
    const selectors = composePluginUi('ideas.selector', 'slot', [], ui.items, locale).items;
    const options = sortedIdeas(placement);
    return ideaGroupOrder
      .map((groupId) => {
        const items = options.filter((idea) => ideaGroupFor(idea) === groupId);
        return {
          id: groupId,
          count: items.length,
          content: (
            <Fragment key={`${locale}:${groupId}`}>
              {items.map((idea) => renderIdeaItem(idea, placement, selectors, close))}
            </Fragment>
          ),
        };
      })
      .filter((group) => group.count > 0);
  }
  function ideaChoices(placement: 'ideas' | 'inspiration' | 'starters', close?: () => void) {
    const locale = desktopLanguage();
    const selectors = composePluginUi('ideas.selector', 'slot', [], ui.items, locale).items;
    const oldSlot = {
      ideas: 'ideas.options',
      inspiration: 'chat.inspiration',
      starters: 'goals.starters',
    }[placement];
    if (placement === 'inspiration') {
      const groups = groupedIdeaSections('inspiration', close);
      const showHeaders = groups.length > 1;
      return (
        <Fragment key={locale}>
          {featureOptions(oldSlot)}
          {groups.map((group) => (
            <div key={group.id} className="idea-menu-group">
              {showHeaders && (
                <div className="idea-menu-group-label">{ideaGroupTitle(group.id)}</div>
              )}
              {group.content}
            </div>
          ))}
        </Fragment>
      );
    }
    const options = sortedIdeas(placement);
    return (
      <Fragment key={locale}>
        {featureOptions(oldSlot)}
        {options.map((idea) => renderIdeaItem(idea, placement, selectors, close))}
      </Fragment>
    );
  }
  function goalActions(goal: GoalSummary, inDetail = false) {
    return (
      <GoalActions
        goal={goal}
        busy={goalUpdating}
        {...(inDetail
          ? { onManage: () => setGoalManaging(true) }
          : { onOpenChat: () => openGoalChat(goal) })}
        onEdit={() => {
          void client.goalDraft(goal.goalId).then(
            (draft) => composeMainDraft(draft.text),
            () => setGoalActionError(t('settings.App.couldNotLoadGoalDetails')),
          );
        }}
        onToggle={() => void updateGoalState(goal, goal.state === 'paused' ? 'active' : 'paused')}
        onEnd={() => setEndingGoalId(goal.goalId)}
      />
    );
  }
  function openGoalChat(goal: Pick<GoalSummary, 'goalId' | 'title'>, request = '') {
    navigateChatTarget({ kind: 'goal', goalId: goal.goalId, title: goal.title });
    if (request) setAdditions((pending) => [...pending, { goalId: goal.goalId, text: request }]);
    show('chat');
  }
  async function updateGoalState(goal: GoalSummary, state: 'active' | 'paused' | 'cancelled') {
    if (goalUpdatePending.current) return;
    goalUpdatePending.current = true;
    setGoalUpdating(true);
    setGoalActionError('');
    try {
      const updated = await client.setGoalState(goal.goalId, state, goal.revision);
      if (state === 'cancelled') setEndingGoalId('');
      setGoals((current) =>
        current.map((item) =>
          item.goalId === updated.goalId && item.revision <= updated.revision ? updated : item,
        ),
      );
    } catch (error) {
      const code = error instanceof Error ? error.message : '';
      setGoalActionError(
        code === 'conflict' || code === 'invalid_transition'
          ? t('settings.App.theGoalStateChangedWait')
          : t('settings.App.theActionIsUnconfirmedWait'),
      );
    } finally {
      goalUpdatePending.current = false;
      setGoalUpdating(false);
    }
  }
  useEffect(() => {
    const native = desktopBridge();
    if (!native && !windowsHost()) return;
    const openMain = () => navigate('chat');
    window.addEventListener('hh-pet-open-main', openMain);
    const receiveUnread = (event: Event) => {
      const value = (event as CustomEvent).detail;
      if (
        value?.identity !== desktopIdentity() ||
        typeof value.main !== 'boolean' ||
        !Array.isArray(value.goalIds) ||
        !value.goalIds.every((id: unknown) => typeof id === 'string')
      )
        return;
      setUnread((previous) => updateUnread(previous, value));
    };
    const open = (event: Event) => {
      const target = (
        event as CustomEvent<
          Partial<AttentionNavigation> & {
            identity: string;
            deliveryId?: string;
            goalId?: string;
            conversationPurpose?: 'history';
            observedConversation?: boolean;
          }
        >
      ).detail;
      if (target?.identity !== desktopIdentity()) return;
      if (target.deliveryId)
        pendingDelivery.current = { identity: target.identity, deliveryId: target.deliveryId };
      const version = ++attentionVersion.current;
      setAttentionOpenError('');
      const current = () =>
        version === attentionVersion.current && target.identity === desktopIdentity();
      const failed = (error: unknown, message: string) => {
        if (!current()) return;
        setAttentionOpenError(message);
        if (error instanceof Error && ['not_found', 'gateway_http_404'].includes(error.message))
          finishNavigation();
      };
      const focus = () => {
        if (target.kind && target.conversationId)
          setAttention({ ...target, kind: target.kind, conversationId: target.conversationId });
      };
      if (target.observedConversation && target.conversationId) {
        void client
          .get(target.conversationId)
          .then((snapshot) => {
            if (!current()) return;
            const active = currentChatTarget.current;
            if (snapshot.purpose === 'history') {
              if (
                active.kind !== 'history' ||
                active.snapshot.conversationId !== snapshot.conversationId
              )
                navigateChatTarget({ kind: 'history', snapshot });
              show('chat');
            } else if (snapshot.goalId) {
              if (active.kind === 'goal' && active.goalId === snapshot.goalId) show('chat');
              else
                openGoalChat({ goalId: snapshot.goalId, title: snapshot.title ?? snapshot.goalId });
            } else {
              navigate('chat');
            }
          })
          .catch(() => {
            if (current())
              setAttentionOpenError(t('desktop.developerTools.couldNotOpenConversation'));
          });
        return;
      }
      if (target.conversationPurpose === 'history' && target.conversationId) {
        void client
          .get(target.conversationId)
          .then((snapshot) => {
            if (!current()) return;
            const active = currentChatTarget.current;
            if (
              active.kind !== 'history' ||
              active.snapshot.conversationId !== snapshot.conversationId
            )
              navigateChatTarget({ kind: 'history', snapshot });
            show('chat');
            focus();
          })
          .catch((error) => failed(error, t('settings.App.couldNotOpenTheSide')));
      } else if (target.goalId && /^[A-Za-z0-9_-]{1,160}$/.test(target.goalId)) {
        void client
          .goal(target.goalId)
          .then((goal) => {
            if (!current()) return;
            const active = currentChatTarget.current;
            if (active.kind === 'goal' && active.goalId === goal.goalId) show('chat');
            else openGoalChat(goal);
            focus();
          })
          .catch((error) => failed(error, t('settings.App.couldNotOpenTheGoal')));
      } else {
        navigate('chat');
        focus();
      }
    };
    const openPets = () => navigate('pets');
    window.addEventListener('hh-open-pets', openPets);
    window.addEventListener('hh-open-attention', open);
    if (windowsHost()) void windowsRequest('petLinkReady').catch(() => {});
    window.addEventListener('hh-unread-changed', receiveUnread);
    void native
      ?.postMessage({ method: 'companionReady', identity: desktopIdentity() })
      .catch(() => {});
    return () => {
      attentionVersion.current++;
      window.removeEventListener('hh-open-pets', openPets);
      window.removeEventListener('hh-open-attention', open);
      window.removeEventListener('hh-pet-open-main', openMain);
      window.removeEventListener('hh-unread-changed', receiveUnread);
    };
  }, []);
  useEffect(() => setGoalActionError(''), [selectedId, endingGoalId]);
  useEffect(() => setGoalManaging(false), [selectedId]);
  useEffect(() => {
    const onHash = () => navigate(pageFromHash());
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, []);

  const mainChat = mainChatRequired && (
    <ChatView
      scopeKey={scopeKey}
      composerDrafts={composerDrafts}
      pluginChat={{ session, navigate, items: ui.items }}
      key="main"
      desktopMain
      defaultConnectionRevision={defaultConnectionRevision}
      onStartupReadyChange={setChatStartupReady}
      onLaunchContentReadyChange={setChatContentReady}
      deferModelCatalog={startsOnChat && Boolean(desktopBridge()) && !chatContentReady}
      {...attentionProps}
      agentName={agentName}
      archiveRequest={archiveRequest}
      renderArchive={(manage, onDiscuss, onClose) => (
        <PartnerArchive
          key={agent.agentId}
          agent={agent}
          onRename={saveArchiveName}
          onDiscuss={onDiscuss}
          onClose={onClose}
          onManageAppearance={() => navigate('pets')}
          initiallyManage={manage}
        />
      )}
      modelSettingsContainer={configuringGoalModel ? null : modelSettingsContainer}
      runtimeSettingsContainer={runtimeSettingsContainer}
      renderRuntimeSettings={(selection) => (
        <SettingsDetailContext.Provider value={settingsNavigationFrame}>
          <HarnessSettingsPanel
            key={dataScopeKey(scope)}
            scope={scope}
            countSlot={runtimeCountSlot}
            selection={selection}
            codexWarning={installedStatus?.codexWarning}
            initiallyExpandCodex={openCodexRepair}
            codexProgress={installedStatus?.codexCliProgress}
            onConfigureModel={() => navigate('models')}
            modelSettingsRevision={modelSettingsRevision}
            onModelsChanged={() => setModelSettingsRevision((v) => v + 1)}
            onProfilesChanged={() => setHarnessRevision((v) => v + 1)}
            defaultConnectionRevision={defaultConnectionRevision}
            onDefaultConnectionChanged={() => setDefaultConnectionRevision((v) => v + 1)}
          />
        </SettingsDetailContext.Provider>
      )}
      onOpenSettings={navigate}
      harnessRevision={harnessRevision}
      modelSettingsRevision={modelSettingsRevision}
      hidden={page !== 'chat' || chatTarget.kind !== 'main'}
      onLatestAssistantMessageChange={
        showChatSessions || settingsPage === 'appearance' ? setMainReplyPreview : undefined
      }
      initialDraft={mainDraft}
      draftAddition={additions.find((item) => item.goalId === null)}
      onDraftAdditionConsumed={consumeAddition}
      onDraftChange={(previous, next) =>
        setMainDraft((current) => (current === previous ? next : current))
      }
      onMessageSubmitted={() => {
        for (const listener of mainMessageListeners.current) listener();
      }}
      composerAccessory={<InspirationMenu choices={(close) => ideaChoices('inspiration', close)} />}
      preferCodex={hasSetup(session.account.providerId)}
      openingKey={
        readOnboarding(localStorage, onboardingKey(session)) === 'opening'
          ? onboardingKey(session)
          : undefined
      }
      openingMessage={
        showOnboarding ? (
          <OnboardingCard
            session={{ ...session, agent }}
            active={page === 'chat' && chatTarget.kind === 'main' && !settingsPage}
            hasGoal={goals.length > 0}
            onNavigate={navigate}
            onCompose={composeMainDraft}
            onGoal={() => navigate(goals.length ? 'goals' : 'ideas')}
            onDismiss={() => {
              localStorage.setItem(onboardingKey(session), 'dismissed');
              setShowOnboarding(false);
            }}
          />
        ) : undefined
      }
      recommendations={
        <div className="chat-plugin-slot">
          {recommendations.errors.map((error) => (
            <FeedbackToast tone="danger" key={error}>
              {error}
            </FeedbackToast>
          ))}
          {recommendations.items
            .filter((item) => item.plugin)
            .map((item) => (
              <PluginSurface
                key={item.id + item.plugin!.activationId}
                onMountChange={(mounted) => {
                  const key = item.id + item.plugin!.activationId;
                  setMountedStartupPlugins((previous) => {
                    if (previous.has(key) === mounted) return previous;
                    const next = new Set(previous);
                    if (mounted) next.add(key);
                    else next.delete(key);
                    return next;
                  });
                }}
                item={item}
                session={{ account, agent }}
                navigate={navigate}
                onCompose={(text) => setMainDraft({ text, replace: true })}
                onMessageSubmitted={(listener) => {
                  mainMessageListeners.current.add(listener);
                  return () => {
                    mainMessageListeners.current.delete(listener);
                  };
                }}
              />
            ))}
        </div>
      }
    />
  );
  const corePage = (
    <>
      {page === 'chat' && chatTarget.kind === 'goal' && (
        <ChatView
          scopeKey={scopeKey}
          composerDrafts={composerDrafts}
          pluginChat={{ session, navigate, items: ui.items }}
          key={chatTarget.goalId}
          {...attentionProps}
          agentName={agentName}
          modelSettingsContainer={modelSettingsContainer}
          onOpenSettings={navigate}
          harnessRevision={harnessRevision}
          modelSettingsRevision={modelSettingsRevision}
          goal={{ goalId: chatTarget.goalId, title: chatGoal?.title ?? chatTarget.title }}
          {...(chatGoal && {
            goalState: chatGoal.state,
            onOpenGoal: () => setSelectedId(chatGoal.goalId),
          })}
          draftAddition={additions.find((item) => item.goalId === chatTarget.goalId)}
          onDraftAdditionConsumed={consumeAddition}
        />
      )}
      {page === 'chat' && chatTarget.kind === 'history' && (
        <ChatView
          scopeKey={scopeKey}
          composerDrafts={composerDrafts}
          pluginChat={{ session, navigate, items: ui.items }}
          key={chatTarget.snapshot.conversationId}
          {...attentionProps}
          agentName={agentName}
          onOpenSettings={navigate}
          harnessRevision={harnessRevision}
          modelSettingsRevision={modelSettingsRevision}
          initialChat={chatTarget.snapshot}
          navigationGuard={navigationGuard.current}
          onOpenSidechat={(snapshot) => {
            setSessionQuery('');
            navigateChatTarget({ kind: 'history', snapshot });
          }}
        />
      )}
      <ConversationSearchPalette
        open={searchPaletteOpen}
        onClose={() => setSearchPaletteOpen(false)}
        client={client}
        agentName={agentName}
        mainPreview={mainChatPreview}
        goals={navigationGoals}
        onOpenMain={() => {
          navigateChatTarget({ kind: 'main' });
          show('chat');
        }}
        onOpenGoal={(goal) => {
          navigateChatTarget({ kind: 'goal', goalId: goal.goalId, title: goal.title });
          show('chat');
        }}
        onOpenSidechat={async (conversationId) => {
          try {
            await navigationGuard.current.openLatest(
              () => client.get(conversationId),
              (snapshot) => {
                setChatTarget({ kind: 'history', snapshot });
                show('chat');
              },
            );
          } catch {
            // ignore open failure
          }
        }}
        onNewSidechat={(sources) => {
          navigateChatTarget({ kind: 'new-sidechat', projectId: null, sources });
          show('chat');
        }}
      />
      {page === 'chat' && chatTarget.kind === 'new-sidechat' && (
        <NewSidechatPage
          client={client}
          scopeKey={scopeKey}
          agentName={agentName}
          projectId={chatTarget.projectId}
          projectName={chatTarget.projectName}
          sources={chatTarget.sources}
          harnessRevision={harnessRevision}
          modelSettingsRevision={modelSettingsRevision}
          onCreated={(snapshot) => {
            navigateChatTarget({ kind: 'history', snapshot });
            show('chat');
          }}
          onClearProject={() =>
            setChatTarget((current) =>
              current.kind === 'new-sidechat'
                ? { ...current, projectId: null, projectName: undefined }
                : current,
            )
          }
          onOpenSettings={(settings) => navigate(settings)}
        />
      )}
      {page === 'updates' && (
        <section className="page card-tab updates-page" aria-labelledby="updates-title">
          <div className="card-tab-surface">
            <header className="card-tab-header">
              <h1 id="updates-title">{t('settings.App.progress')}</h1>
            </header>
            <GoalUpdatesPanel
              key={scopeKey}
              feed={goalUpdates}
              onIdeas={() => navigate('ideas')}
              onGoal={(goalId) => {
                setSelectedId(goalId);
                return true;
              }}
            />
          </div>
        </section>
      )}
      {itemsOpened && (
        <ItemsPage
          key={scopeKey}
          agentName={agentName}
          versions={versions}
          scopeKey={scopeKey}
          goals={goals}
          onOpenGoal={setSelectedId}
          goalDetailOpen={Boolean(selectedGoal)}
          goalDetailError={selectedId && !selectedGoal ? goalActionError : ''}
          onCompose={composeItemDraft}
          active={page === 'todo'}
        />
      )}
      {page === 'goals' && (
        <GoalPage
          goals={goals}
          onMore={goalPage.cursor ? goalPage.more : undefined}
          loaded={goalsLoaded}
          error={
            goalsError || ideaStartError || (!endingGoalId && !selectedId ? goalActionError : '')
          }
          onCreate={manualGoal ? () => setSelectedIdea(manualGoal) : undefined}
          onOpen={setSelectedId}
          actions={goalActions}
          onIdeas={() => navigate('ideas')}
          starters={ideaChoices('starters')}
        />
      )}
      {page === 'ideas' && (
        <IdeasPanel
          agentName={agentName}
          groups={groupedIdeaSections('ideas')}
          extra={featureOptions('ideas.options')}
          error={ideaStartError}
        />
      )}
    </>
  );

  const settingsContent = (
    <>
      {settingsPage === 'appearance' && (
        <section className="page settings-general appearance-page">
          {isWorkbenchPagePreview() ? (
            <AppearanceSettings />
          ) : (
            <ThemePicker
              key={themeScope}
              onCreate={() => composeMainDraft(t('skin.createDraft'))}
              avatar={<Avatar />}
              agentName={agentName}
              message={mainChatPreview}
            />
          )}
        </section>
      )}
      {settingsPage === 'about' && (
        <section className="page settings-general">
          <GeneralSettingsAccount
            session={{ account, agent }}
            onAccountChange={setAccount}
            onAgentChange={setAgent}
          />
          <SettingsFormGroup className="settings-general-group connection-list general-local-list">
            {(desktopBridge() || installedWindows()) && (
              <EgoLiteInstall cache={desktopSettingsCache} inGeneralSettings />
            )}
            {windowsHost() && !installedWindows() && <WindowsEgoLiteNotice inGeneralSettings />}
            <ComputerUseAccessPanel key={connectionScope} />
          </SettingsFormGroup>
          <SettingsFormGroup className="settings-general-group settings-preferences">
            <LanguageSettings />
            <AssistantStyleSettings key={connectionScope} />
            <GeneralSettingsFeedback />
            <AutoDownloadUpdateSetting />
            <BuildInfo />
          </SettingsFormGroup>
        </section>
      )}
      {settingsPage === 'storage-space' &&
        (showStorageSpace ? (
          <StorageSpacePanel storage={storageSpace} />
        ) : (
          <FeedbackToast>{t('settings.App.storageIsAvailableInThe')}</FeedbackToast>
        ))}
      {settingsPage === 'connections' && (
        <PluginTabs {...tabs} session={{ account, agent }} navigate={navigate}>
          <ConnectionsPanel
            key={connectionScope}
            cache={desktopSettingsCache}
            authorization={channelAuthorization}
            connectorCli={connectorCli}
            session={{ account, agent }}
            plugins={ui.items}
            navigate={navigate}
          />
        </PluginTabs>
      )}
      {settingsPage && isModelUsagePage(settingsPage) && (
        <ModelUsagePanel page={settingsPage} onNavigate={navigate} />
      )}
      {settingsPage === 'output-rules' && <OutputRulesSettings key={connectionScope} />}
      {settingsPage === 'devices' && (
        <MultiDeviceAccessSettings
          key={connectionScope}
          session={{ account, agent }}
          onAccountChange={setAccount}
          onAgentChange={setAgent}
        />
      )}
      {settingsPage === 'memory-store' && <MemorySettingsPage />}
      {settingsPage === 'activity' && (
        <IngestionPanel
          key={connectionScope}
          goals={goals}
          onOpenMain={() => navigate('chat')}
          onOpenProgress={() => navigate('updates')}
        />
      )}
      {settingsPage === 'skills' && <SkillsPanel />}
      {settingsPage === 'pets' && <PetsPanel />}
      {settingsPage === 'runtime' && (
        <section className="page runtime-settings grouped-settings">
          <div ref={setRuntimeSettingsContainer} />
          {!hasSetup(session.account.providerId) &&
            !workbenchEnabled &&
            (typeof installedStatus?.codexIsolation === 'boolean' ? (
              <CodexIsolationSettings
                key={String(installedStatus.codexIsolation)}
                enabled={installedStatus.codexIsolation}
                archiveAvailable={installedStatus.codexArchiveAvailable === true}
              />
            ) : (
              <div className="runtime-isolation-unavailable settings-group">
                <strong>{t('settings.App.codexDirectoryIsolation')}</strong>
                <p>{t('settings.App.thisLaunchModeDoesNot')}</p>
              </div>
            ))}
        </section>
      )}
      {settingsPage === 'models' && (
        <section className="page unified-model-settings grouped-settings">
          <div ref={setModelSettingsContainer} />
          <DecisionSettingsPanel />
          {featureOptions('settings.models')}
        </section>
      )}
      {settingsPage === 'plugins' && (
        <PluginsPanel
          key={connectionScope}
          pluginUpdates={pluginUpdates}
          onConnections={() => navigate('connections')}
        />
      )}
    </>
  );
  const settingsPlugin = pages.items.find((item) => item.id === settingsPage && item.plugin);

  return (
    <div
      className="desktop-app"
      // WebKit can report keyboard-visible focus when a pointer-dismissed dialog restores it.
      onPointerDownCapture={({ currentTarget }) =>
        currentTarget.setAttribute('data-pointer-navigation', '')
      }
      onKeyDownCapture={({ currentTarget, key }) => {
        if (['Tab', 'Enter', ' ', 'Escape'].includes(key) || key.startsWith('Arrow'))
          currentTarget.removeAttribute('data-pointer-navigation');
      }}
      data-hh-releasable={
        page === 'chat' &&
        chatTarget.kind === 'main' &&
        !additions.length &&
        !settingsPage &&
        !goalUpdating
          ? 'true'
          : undefined
      }
    >
      <aside className="rail" aria-label={t('settings.App.mainNavigation')}>
        <nav>
          {pages.items
            .filter((item) => !isSettingsPage(item.id))
            .map((item) => {
              const { id, label } = item;
              const unreadLabel =
                id === 'chat' && hasUnread
                  ? t('settings.App.unreadMessages')
                  : id === 'updates' && goalUpdates.hasUnread
                    ? t('settings.App.unreadProgress2')
                    : '';
              if (id === 'chat') {
                return (
                  <div className="chat-nav-entry" key={id}>
                    <button
                      ref={sessionToggleRef}
                      className={`nav-button ${page === 'chat' ? 'active' : ''}`}
                      aria-label={t('settings.App.sessions') + unreadLabel}
                      aria-controls="session-list"
                      aria-expanded={showChatSessions}
                      aria-current={page === 'chat' ? 'page' : undefined}
                      onKeyDown={handleSessionEscape}
                      onClick={(event) => {
                        if (page !== 'chat') {
                          show('chat');
                          setMainChatOpened(true);
                        }
                        setDrawerOverride(!showChatSessions);
                        if (!showChatSessions && event.detail === 0)
                          requestAnimationFrame(() =>
                            sessionDrawerRef.current
                              ?.querySelector<HTMLInputElement>('input[type="search"]')
                              ?.focus({ preventScroll: true }),
                          );
                      }}
                    >
                      <NavigationIcon name="rail-chat" active={page === 'chat'} />
                      {unreadLabel && <span className="unread-dot" aria-hidden="true" />}
                    </button>
                    <div className="session-pin-menu">
                      <button
                        type="button"
                        aria-pressed={chatsPinned}
                        onClick={() => setSessionPinned(!chatsPinned)}
                      >
                        <Icon name="pin" />
                        {t(chatsPinned ? 'settings.App.unpinSessions' : 'settings.App.pinSessions')}
                      </button>
                    </div>
                  </div>
                );
              }
              return (
                <button
                  key={id}
                  className={`nav-button ${page === id ? 'active' : ''}`}
                  aria-label={label + unreadLabel}
                  aria-current={page === id ? 'page' : undefined}
                  onClick={() => navigate(id)}
                >
                  <NavigationIcon
                    name={navigation.find(([key]) => key === id)?.[2] ?? 'apps'}
                    active={page === id}
                  />
                  {unreadLabel && <span className="unread-dot" aria-hidden="true" />}
                  <UiTooltip className="hh-inline-tooltip" aria-hidden="true">
                    {label}
                  </UiTooltip>
                </button>
              );
            })}
        </nav>
        <div className="rail-actions">
          <DesktopUpdateButton />
          <AccountMenu account={account} onConfigure={() => navigate('about')} />
        </div>
      </aside>
      <SessionColumn
        open={showChatSessions}
        onInteractingChange={setChatsResizing}
        hidden={page !== 'chat'}
      >
        <div className="chat-drawer-clip" key={scopeKey}>
          <aside
            id="session-list"
            ref={sessionDrawerRef}
            className={'chat-drawer' + (showChatSessions ? ' is-visible' : '')}
            aria-hidden={!showChatSessions}
            inert={!showChatSessions}
            aria-label={t('settings.App.sessionList')}
            onKeyDown={handleSessionEscape}
          >
            <Sidechats
              navigationGuard={navigationGuard.current}
              key={scopeKey + ':' + harnessRevision}
              scopeKey={scopeKey}
              client={client}
              visible={showChatSessions}
              query={sessionQuery}
              onQueryChange={setSessionQuery}
              onOpenSearch={() => setSearchPaletteOpen(true)}
              onConfigureRuntime={() => navigate('runtime')}
              selectedId={
                chatTarget.kind === 'history' ? chatTarget.snapshot.conversationId : undefined
              }
              onOpen={(snapshot) => {
                navigateChatTarget({ kind: 'history', snapshot });
                show('chat');
              }}
              onNewSidechat={(draft) => {
                navigateChatTarget({ kind: 'new-sidechat', ...draft });
                show('chat');
              }}
              onArchived={(id) => {
                if (chatTarget.kind === 'history' && chatTarget.snapshot.conversationId === id)
                  navigateChatTarget({ kind: 'main' });
              }}
            >
              <button
                className={'main-chat-card' + (chatTarget.kind === 'main' ? ' selected' : '')}
                style={mainChatColorStyle(mainChatColor)}
                aria-current={chatTarget.kind === 'main' ? 'page' : undefined}
                aria-label={mainChatLabel}
                data-ui-tooltip={mainChatLabel}
                onClick={() => {
                  setMainGreeting(performance.now());
                  navigate('chat');
                }}
              >
                <MainChatCardContent
                  avatar={<Avatar greeting={mainGreeting} onReadyChange={setRailAvatarReady} />}
                  agentName={agentName}
                  message={mainChatPreview}
                />
                {unread.main && (
                  <span
                    className="unread-dot"
                    role="img"
                    aria-label={t('settings.App.unreadMessages2')}
                  />
                )}
              </button>
              {(sidebarGoals.length > 0 || goalPage.cursor || goalsError) && (
                <section className="goal-session-group" aria-label={t('settings.App.goalSession')}>
                  <h2 className="session-section-title">{t('settings.App.goalSession')}</h2>
                  {goalsError && <FeedbackToast tone="danger">{goalsError}</FeedbackToast>}
                  <div className="goal-session-rows">
                    {sidebarGoals
                      .filter((goal) =>
                        goal.title
                          .toLocaleLowerCase()
                          .includes(sessionQuery.trim().toLocaleLowerCase()),
                      )
                      .map((goal) => (
                        <button
                          key={goal.goalId}
                          className={
                            page === 'chat' &&
                            chatTarget.kind === 'goal' &&
                            chatTarget.goalId === goal.goalId
                              ? 'selected'
                              : ''
                          }
                          aria-label={t('settings.App.openGoalSession', { title: goal.title })}
                          data-ui-tooltip={goal.title}
                          onClick={() => openGoalChat(goal)}
                        >
                          <span className="goal-session-label">
                            <span className="goal-session-title">{goal.title}</span>
                          </span>
                          {unread.goalIds.includes(goal.goalId) && (
                            <span
                              className="unread-dot"
                              role="img"
                              aria-label={t('settings.App.unreadMessages2')}
                            />
                          )}
                        </button>
                      ))}
                    {goalPage.cursor && (
                      <button onClick={goalPage.more}>{t('settings.refinement.loadMore')}</button>
                    )}
                  </div>
                </section>
              )}
            </Sidechats>
          </aside>
        </div>
      </SessionColumn>
      <main className="app-main">
        <InstalledStatus
          warnings={installedStatus?.settingsAvailable ? installedStatus.warnings : []}
          codexWarning={installedStatus?.codexWarning}
          onSettings={() => navigate('runtime')}
          onCodexRepair={
            installedStatus?.codexRepairRequired
              ? () => {
                  navigate('runtime');
                  setOpenCodexRepair(true);
                }
              : undefined
          }
        />
        <header className="app-header">
          {page !== 'chat' && (
            <button
              className="persona"
              aria-label={t('settings.App.returnToMainChat')}
              data-ui-tooltip={t('settings.App.mainChat')}
              onClick={() => navigate('chat')}
            >
              <span className="persona-avatar">
                <Avatar />
              </span>
              <strong data-ui-tooltip={agentName}>{agentName}</strong>
            </button>
          )}
        </header>
        {(attentionOpenError || ui.error || pages.errors.length > 0) && (
          <>
            {attentionOpenError && (
              <FeedbackToast tone="danger">{attentionOpenError}</FeedbackToast>
            )}
            {ui.error && <FeedbackToast tone="danger">{ui.error}</FeedbackToast>}
            {pages.errors.map((error) => (
              <FeedbackToast tone="danger" key={error}>
                {error}
              </FeedbackToast>
            ))}
          </>
        )}
        {mainChat}
        {corePage}
      </main>
      <OverlayPresence>
        {settingsPage && (
          <SettingsDetailContext.Provider value={settingsNavigationFrame}>
            <SettingsDialog
              detailHostRef={setSettingsDetailHost}
              page={settingsPage}
              onNavigate={navigate}
              onClose={closeSettings}
              storageSpaceAvailable={storageSpaceAvailable}
              headingActions={
                showStorageSpace && (
                  <button
                    type="button"
                    className="icon-button storage-refresh"
                    aria-label={
                      storageSpace.busy === 'refresh'
                        ? t('settings.App.refreshing2')
                        : t('settings.App.refreshStorage')
                    }
                    aria-busy={storageSpace.busy === 'refresh'}
                    data-ui-tooltip={t('settings.App.refreshStorage')}
                    disabled={Boolean(storageSpace.busy)}
                    onClick={storageSpace.refresh}
                  >
                    <Icon name="refresh" />
                  </button>
                )
              }
              connectionsNeedAttention={connectorCli.needsAttention}
              runtimeCountRef={setRuntimeCountSlot}
              extraPages={pages.items.filter((item) => item.id.includes(':'))}
            >
              {settingsPlugin ? (
                <PluginSurface
                  key={settingsPlugin.plugin!.activationId + settingsPlugin.contributionId}
                  item={settingsPlugin}
                  session={{ account, agent }}
                  navigate={navigate}
                  fallback={settingsContent}
                />
              ) : settingsPage.includes(':') ? (
                <p role="status">
                  {ui.revision ? (
                    t('settings.App.thisPluginPageIsUnavailable')
                  ) : (
                    <LoadingLabel>{t('settings.App.loadingPluginPage')}</LoadingLabel>
                  )}
                </p>
              ) : (
                settingsContent
              )}
            </SettingsDialog>
          </SettingsDetailContext.Provider>
        )}
      </OverlayPresence>
      <OverlayPresence>
        {runtimeTraceOpen && (
          <DeveloperTools key={scopeKey} onClose={() => setRuntimeTraceOpen(false)} />
        )}
      </OverlayPresence>
      <OverlayPresence>
        {selectedIdea && (
          <IdeaDialog
            key={selectedIdea.activationId + selectedIdea.id}
            idea={selectedIdea}
            agentName={agentName}
            onClose={() => setSelectedIdea(undefined)}
            onCompose={(text) => {
              setSelectedIdea(undefined);
              composeMainDraft(text);
            }}
          />
        )}
      </OverlayPresence>
      <OverlayPresence>
        {selectedGoal && (
          <Drawer
            title={selectedGoalTask ? selectedGoalTask.title : selectedGoal.title}
            className="prd-dialog goal-detail-dialog"
            focusTitleOnOpen
            onBack={
              selectedGoalTask
                ? () => {
                    const prevTask = selectedGoalTask;
                    setSelectedGoalTask(undefined);
                    setRestoreGoalTask((prev) => ({
                      taskId: prevTask.taskId,
                      scrollTop: prevTask.scrollTop,
                      seq: (prev?.seq ?? 0) + 1,
                    }));
                  }
                : undefined
            }
            backLabel={t('desktop.task.backToGoal')}
            onClose={() => {
              setSelectedGoalTask(undefined);
              setRestoreGoalTask(undefined);
              setSelectedId('');
            }}
            actions={selectedGoalTask ? undefined : goalActions(selectedGoal, true)}
          >
            {!selectedGoalTask && (
              <>
                <p className="goal-modal-description">{selectedGoal.description}</p>
                {goalActionError && <FeedbackToast tone="danger">{goalActionError}</FeedbackToast>}
                {goalsError && <FeedbackToast tone="danger">{goalsError}</FeedbackToast>}
                <button
                  type="button"
                  className="pill goal-modal-continue"
                  onClick={() => openGoalChat(selectedGoal)}
                >
                  {t('settings.App.openSession')}
                </button>
              </>
            )}
            <GoalRuntimeDetail
              key={selectedGoal.goalId}
              goalId={selectedGoal.goalId}
              goalTitle={selectedGoal.title}
              state={selectedGoal.state}
              versions={versions}
              latestDelta={goalUpdates.latestDelta}
              managing={goalManaging}
              onCloseManagement={() => setGoalManaging(false)}
              activeTaskId={selectedGoalTask?.taskId ?? ''}
              selectedTaskSnapshot={selectedGoalTask?.snapshot}
              restoreTask={restoreGoalTask}
              onSelectTask={(task, scrollTop) => {
                setSelectedGoalTask({
                  taskId: task.taskId,
                  title: task.title,
                  scrollTop,
                  snapshot: task,
                });
              }}
              onBackToGoal={(deleted) => {
                const prevTask = selectedGoalTask;
                setSelectedGoalTask(undefined);
                if (prevTask && !deleted) {
                  setRestoreGoalTask((prev) => ({
                    taskId: prevTask.taskId,
                    scrollTop: prevTask.scrollTop,
                    seq: (prev?.seq ?? 0) + 1,
                  }));
                }
              }}
              onActiveTaskTitleChange={(title) => {
                setSelectedGoalTask((current) =>
                  current && current.title !== title ? { ...current, title } : current,
                );
              }}
            />
          </Drawer>
        )}
      </OverlayPresence>
      <OverlayPresence>
        {endingGoal && (
          <Drawer
            title={t('settings.App.endGoal')}
            className="prd-dialog goal-form-dialog"
            onClose={() => {
              if (!goalUpdatePending.current) setEndingGoalId('');
            }}
          >
            <p>
              {t('settings.App.end')}
              {endingGoal.title}
              {t('settings.App.andStopFollowingItIts')}
            </p>
            {goalActionError && <FeedbackToast tone="danger">{goalActionError}</FeedbackToast>}
            <div className="detail-actions">
              <button className="pill" disabled={goalUpdating} onClick={() => setEndingGoalId('')}>
                {t('settings.App.back')}
              </button>
              <button
                className="pill primary"
                disabled={
                  goalUpdating ||
                  endingGoal.state === 'cancelled' ||
                  endingGoal.state === 'achieved'
                }
                onClick={() => void updateGoalState(endingGoal, 'cancelled')}
              >
                {goalUpdating ? (
                  <LoadingLabel>{t('settings.App.ending')}</LoadingLabel>
                ) : (
                  t('settings.App.endGoal')
                )}
              </button>
            </div>
          </Drawer>
        )}
      </OverlayPresence>
    </div>
  );
}
