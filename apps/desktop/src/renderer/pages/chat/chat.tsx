import { useVisibleReceipts } from '../../host/use-visible-receipts.js';
import { useBackdropDismiss } from '../../ui/use-backdrop-dismiss.js';
import { UiTooltip } from '../../ui/ui-tooltip.js';
import type { NavigationIntentGuard } from './conversation-search.js';
import { ForkIcon, useSidechatFork } from './sidechat-fork.js';
import { SpeechInput } from './speech-input.js';
import { selectRuntimeModel } from '@hi-harness/contracts/model';
import type { MessageKey } from '../../i18n/locale-messages.js';
import { failureMessages } from '../../i18n/runtime-failures.js';
import {
  appendDraftText,
  applyPrefill,
  hasVisibleDraft,
  ConversationDrafts,
  emptyComposerDraft,
  type ComposerDraft,
  type DraftPrefill,
} from './composer-draft.js';
import './chat-run-attachments.css';
import { chatPages, trackQuery } from '../../host/analytics.js';
import { companionContextBridge, snapshotWindowsChat } from '../../host/desktop-bridge.js';
import { ScrollLoader } from '../../ui/scroll-loader.js';
import { OverlayPresence } from '../../ui/overlay-presence.js';
import { BackgroundBudgetNotice } from '../models/background-budget.js';
import { PluginSurface, composePluginUi } from '../plugins/plugin-ui.js';
import {
  pluginInstallOptions,
  pluginUninstallCommand,
  pluginUpdateCommand,
} from '@hi-harness/contracts/plugin';
import type { PluginUiView, ChatExtensionLabel, GoalSummary } from '@hi-harness/contracts';
import type { ComponentProps } from 'react';
import { desktopLanguage, t } from '../../i18n/locale.js';
import { LoadingLabel, LoadingSpinner } from '../../ui/loading.js';
import { GoalRunEntry } from '../goals/goal-run-entry.js';
import { GoalStatusChip } from '../goals/goal-status-chip.js';
import { Chip } from '@heroui/react/chip';
import './attachments.css';
import {
  ManagedSidechatRunSummary,
  PendingSidechatRun,
  SidechatDrilldownLinks,
} from './sidechat-run-summary.js';
import { projectMonogram, projectTone } from './project-picker.js';
import { currentRunProgress, runToolLabel } from './run-progress.js';
import { toolFailure, runToolNotice } from '../diagnostics/tool-diagnostics.js';
import type { ChatFileSource } from '../../host/native-channels.js';
import { AttachmentDrafts } from './attachment-drafts.js';
import {
  attachmentMarkdown,
  chooseChatFiles,
  attachmentRequest,
  savePastedFiles,
  type Attachment,
} from './attachments.js';
import {
  ArtifactCards,
  ArtifactPreviewPanel,
  artifactsByMessage,
  chatPreviewKey,
  type ChatPreview,
} from './cards/artifact-cards.js';
import type { PreparedSessionReference } from '@hi-harness/contracts';
import './cards/artifacts.css';
import './chat-layout.css';
import {
  ReferenceComposer,
  type ReferenceComposerHandle,
} from './references/reference-composer.js';
import { referenceDraftText } from './references/reference-draft.js';
import { UserMessage } from './messages/message-reference-chips.js';
import { UserMessageText } from './messages/user-message-text.js';
import { useSessionReferences } from './references/session-references.js';
import { QuoteBlock, QuotableMessage } from './messages/message-quote.js';
import { RecalledMemories } from './recalled-memories.js';
import type { MessageQuoteInput, MessageQuote } from '@hi-harness/contracts';
import { desktopIdentity } from '../../host/account-client.js';
import {
  stripSidechatSystemText,
  canQuoteMessage,
  computerUseApprovalDetails,
  genericFormTemplateId,
  questionnaireTemplateId,
} from '@hi-harness/contracts';
import { GenericFormCard, savedFormSchema } from './cards/generic-form-card.js';
import { QuestionnaireCard, questionnaireSchema } from './cards/questionnaire-card.js';
import './cards/questionnaire-card.css';
import {
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useSyncExternalStore,
  useMemo,
  useCallback,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { client } from '../../host/chat-client.js';

import { readChatProfiles, resolveChatProfiles } from './chat-profiles.js';
import {
  currentModelChoice,
  modelKey,
  modelSelectionKey,
  modelSourceLabel,
  runtimeModelChoices,
} from '../models/model-catalog.js';

import { ChatMessages, type ChatMessagesHandle } from './chat-messages.js';
import {
  assistantRepliesByRun,
  chatNavigationTurns,
  retainOpeningPage,
  type SeenMessage,
  chatTimeline,
  mergeSubmissions,
  type SubmittedMessage,
  sidechatRunPresentation,
  sidechatDisplayTitle,
  latestAssistantReply,
  sidechatDisplayMessages,
} from './chat-timeline.js';
import type { ChatSubscription, SyncState } from '@hi-harness/client-sdk';
import type {
  AttentionItem,
  ChatMessage,
  ChatProfile,
  RuntimeModelSelection,
  RuntimePermission,
  ChatSnapshot,
  ConversationRun,
  ConversationRunStatus,
  ConversationRunSummary,
  MessageContent,
} from '@hi-harness/contracts';
import { createPortal } from 'react-dom';
import { ModelPicker, type ExecutionSelectionPatch } from '../models/model-picker.js';
import { PermissionMenu } from './permission-menu.js';
import type { RuntimeSelection } from '../harnesses/harness-settings.js';
import { RuntimeConversationModels } from '../models/model-settings.js';
import { FeedbackToast } from '../../ui/result-toast.js';
import { SettingsDetailContext, Drawer, Icon, IconButton } from '../../ui/components.js';
import { PetAvatar as Avatar, chatPetAction } from '../pets/pet-avatar.js';
import { UiEmptyState } from '../../ui/ui-empty-state.js';
import { MessageMarkdown } from './messages/message-markdown.js';
import { SchedulesPanel } from '../schedules/schedules.js';
import { Tabs } from '@heroui/react/tabs';
import { UserQuestionFlow } from './user-question-flow.js';
import { steeringStatus } from './steering.js';
import { ResourceApprovalDetails } from './cards/resource-approval.js';
import { useRuntimeCatalogs } from '../models/use-runtime-catalogs.js';
import { useModelFavorites } from '../models/model-favorites.js';
import { checkCodexHealth, checkRuntimeReady } from '../harnesses/runtime-readiness.js';

/** Switching Runtime settings normally takes a second or two; past this the spinner must give way. */
const switchLimitMs = 15_000;
class SwitchTimeout extends Error {}
function withinSwitchLimit<T>(request: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new SwitchTimeout('switch_timeout')), switchLimitMs);
  });
  return Promise.race([request, limit]).finally(() => clearTimeout(timer));
}
/** 资源审批只展示命令，其他审批保留原有详情。 */
function ApprovalDetails({ kind, details }: { kind: string; details: unknown }) {
  if (kind === 'resource') return <ResourceApprovalDetails details={details} />;
  const d = (details ?? {}) as Record<string, unknown>;
  const text = (key: string) => (typeof d[key] === 'string' ? (d[key] as string) : '');
  const changes = Array.isArray(d['changes']) ? (d['changes'] as unknown[]) : [];
  return (
    <div className="approval-details">
      {text('reason') && <p>{text('reason')}</p>}
      {kind === 'command' && text('command') && (
        <>
          <span>{t('desktop.chat.command')}</span>
          <code>{text('command')}</code>
        </>
      )}
      {kind === 'file-change' && changes.length > 0 && (
        <>
          <span>{t('desktop.chat.editFiles')}</span>
          <ul>
            {changes.map((change, index) => (
              <li key={index}>{typeof change === 'string' ? change : JSON.stringify(change)}</li>
            ))}
          </ul>
        </>
      )}
      {text('cwd') && (
        <>
          <span>{t('desktop.chat.directory')}</span>
          <code>{text('cwd')}</code>
        </>
      )}
      {text('grantRoot') && (
        <>
          <span>{t('desktop.chat.accessScope')}</span>
          <code>{text('grantRoot')}</code>
        </>
      )}
      {kind === 'tool' && <code>{JSON.stringify(details)}</code>}
    </div>
  );
}
const permissionLabels = {
  ask: {
    name: 'desktop.chat.requestApproval',
    icon: 'shield',
    hint: 'desktop.chat.requestApprovalHint',
  },
  auto: {
    name: 'desktop.chat.approveForMe',
    icon: 'shield-check',
    hint: 'desktop.chat.approveForMeHint',
  },
  full: {
    name: 'desktop.chat.fullAccess',
    icon: 'shield-alert',
    hint: 'desktop.chat.fullAccessHint',
  },
} as const;
const antigravityPermissionLabels = {
  ask: { ...permissionLabels.ask, hint: 'desktop.chat.antigravityAskHint' },
  auto: {
    ...permissionLabels.auto,
    name: 'desktop.chat.antigravityAcceptEdits',
    hint: 'desktop.chat.antigravityAcceptEditsHint',
  },
  full: { ...permissionLabels.full, hint: 'desktop.chat.antigravityFullHint' },
} as const;
const deliveryErrors: Record<string, MessageKey> = {
  invalid_request: 'desktop.chat.invalidMessage',
  too_large: 'desktop.chat.messageTooLarge',
  unauthenticated: 'desktop.chat.signInExpired',
  forbidden: 'desktop.chat.sendForbidden',
  not_found: 'desktop.chat.chatMissing',
  conflict: 'desktop.chat.sendConflict',
  rate_limited: 'desktop.chat.sendRateLimited',
};
const active = (
  chat?: ChatSnapshot,
): chat is ChatSnapshot & { status: 'starting' | 'running' | 'awaiting_approval' } =>
  Boolean(chat && ['starting', 'running', 'awaiting_approval'].includes(chat.status));
const runStatus: Record<ConversationRunStatus, { text: MessageKey; tone: string }> = {
  starting: {
    text: 'desktop.chat.queued',
    tone: 'blue',
  },
  running: {
    text: 'desktop.chat.running',
    tone: 'blue',
  },
  awaiting_approval: {
    text: 'desktop.chat.waitingApproval',
    tone: 'blue',
  },
  succeeded: {
    text: 'desktop.chat.completed',
    tone: 'green',
  },
  failed: {
    text: 'desktop.chat.failed',
    tone: 'red',
  },
  cancelled: {
    text: 'desktop.chat.canceled',
    tone: 'grey',
  },
  unknown_outcome: {
    text: 'desktop.chat.incompleteOutcome',
    tone: 'grey',
  },
};

const runChipColors: Readonly<Record<string, 'accent' | 'success' | 'warning' | 'danger'>> = {
  blue: 'accent',
  active: 'accent',
  green: 'success',
  success: 'success',
  warning: 'warning',
  red: 'danger',
  danger: 'danger',
};

function RunStatusChip({ tone, label }: { tone: string; label: string }) {
  return (
    <Chip
      className="run-status-chip"
      size="sm"
      variant="soft"
      color={runChipColors[tone] ?? 'default'}
    >
      <Chip.Label>{label}</Chip.Label>
    </Chip>
  );
}

const triggerTitles = {
  event: 'desktop.chat.relatedMessageReceived',
  session: 'desktop.chat.conversationDelegation',
  platform: 'desktop.chat.statusUpdate',
} as const;
const activitySources = {
  human: 'desktop.activity.sourceHuman',
  event: 'desktop.activity.sourceEvent',
  session: 'desktop.activity.sourceSession',
  platform: 'desktop.activity.sourcePlatform',
  goal: 'desktop.activity.sourceGoal',
} as const;
const hm = (iso: string) => {
  const d = new Date(iso);
  return Number.isNaN(d.getTime())
    ? ''
    : d.toLocaleTimeString(desktopLanguage(), {
        hour12: false,
        hour: '2-digit',
        minute: '2-digit',
      });
};
const dayLabel = (iso: string) => {
  const d = new Date(iso);
  return Number.isNaN(d.getTime())
    ? ''
    : d.toLocaleDateString(desktopLanguage(), { month: 'long', day: 'numeric' });
};
const duration = (start: string, end?: string) => {
  const ms = (end ? Date.parse(end) : Date.now()) - Date.parse(start);
  if (!Number.isFinite(ms) || ms < 0) return '';
  const sec = Math.round(ms / 1000);
  return sec < 60
    ? sec + t('desktop.chat.secondAbbreviation')
    : Math.floor(sec / 60) +
        t('desktop.chat.minuteAbbreviation') +
        (sec % 60) +
        t('desktop.chat.secondAbbreviation');
};
interface Step {
  key: string;
  label: string;
  kind: 'start' | 'text' | 'tool' | 'end';
  failed?: boolean;
  call?: Extract<MessageContent, { type: 'tool_call' }>;
  result?: Extract<MessageContent, { type: 'tool_result' }>;
  text?: string;
  final?: boolean;
}
function buildSteps(run: ConversationRun): Step[] {
  const results = new Map<string, Extract<MessageContent, { type: 'tool_result' }>>();
  for (const m of run.messages)
    for (const c of m.content) if (c.type === 'tool_result') results.set(c.callId, c);
  const steps: Step[] = [{ key: 'start', label: t('desktop.chat.start'), kind: 'start' }];
  let final = '';
  for (const m of run.messages)
    m.content.forEach((c, i) => {
      const key = m.id + ':' + i;
      if (c.type === 'tool_call') {
        const result = results.get(c.callId);
        steps.push({
          key,
          label: runToolLabel(c.name, c.arguments),
          kind: 'tool',
          call: c,
          ...(result ? { result, failed: result.isError } : {}),
        });
      } else if (c.type === 'text' && m.role === 'assistant') {
        if (m.phase === 'final_answer') final += (final ? '\n' : '') + c.text;
        else steps.push({ key, label: t('desktop.chat.explanation'), kind: 'text', text: c.text });
      }
    });
  const status = run.status;
  steps.push({
    key: 'end',
    label: status === 'succeeded' ? t('desktop.chat.completed') : t(runStatus[status].text),
    kind: 'end',
    failed: status === 'failed',
    ...(final ? { text: final, final: true } : {}),
  });
  return steps;
}
const paragraphs = (text: string) =>
  text
    .split(/\n+/)
    .filter(Boolean)
    .map((t, i) => <p key={i}>{t}</p>);
function RunStatusIcon({ status }: { status: ConversationRunStatus }) {
  const tone = runStatus[status].tone;
  return (
    <span className={'run-icon ' + tone} aria-hidden="true">
      {status === 'succeeded' ? (
        <Icon name="check" />
      ) : status === 'failed' ? (
        <Icon name="close" />
      ) : tone === 'blue' ? (
        <LoadingSpinner />
      ) : (
        <i className="run-dot" />
      )}
    </span>
  );
}
const tagLabels = {
  do: 'desktop.chat.needsAttention',
  wait: 'desktop.chat.awaitMoreInformation',
  record: 'desktop.chat.recordOnly',
  trash: 'desktop.chat.ignore',
} as const;

/** The original events behind an event-triggered Run, as decided by the event center. */
function TriggerEvents({ batchId }: { batchId: string }) {
  const [events, setEvents] = useState<Awaited<ReturnType<typeof client.eventBatch>>['events']>();
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    client
      .eventBatch(batchId)
      .then((batch) => setEvents(batch.events))
      .catch(() => setFailed(true));
  }, [batchId]);
  if (failed) return <p className="run-muted">{t('desktop.chat.relatedMessageUnavailable')}</p>;
  if (!events)
    return (
      <p className="run-muted">
        <LoadingLabel>{t('desktop.chat.relatedMessageLoading')}</LoadingLabel>
      </p>
    );
  // One event is judged once per target (main chat and Goal session); show it once.
  const byRequest = new Map<string, typeof events>();
  for (const entry of events)
    byRequest.set(entry.event.request_id, [
      ...(byRequest.get(entry.event.request_id) ?? []),
      entry,
    ]);
  const grouped = [...byRequest.values()];
  return (
    <>
      {grouped.map((same) => {
        const { event } = same[0]!;
        const tags = new Intl.ListFormat(desktopLanguage()).format(
          same.map(({ decision_result: d }) =>
            t('desktop.chat.relatedDecision', {
              scope: t(
                d.target.type === 'goal_session' ? 'desktop.chat.goal' : 'desktop.chat.mainChat',
              ),
              decision: Object.hasOwn(tagLabels, d.tag) ? t(tagLabels[d.tag]) : d.tag,
            }),
          ),
        );
        return (
          <div key={event.request_id} className="trigger-event">
            <div className="run-muted">
              {event.client.app} · {tags} ·{' '}
              {new Date(event.timestamp).toLocaleString(desktopLanguage())}
            </div>
            <div className="trigger-text">
              {typeof event.body === 'string' ? event.body : JSON.stringify(event.body, null, 2)}
            </div>
          </div>
        );
      })}
    </>
  );
}

/** Which session handed this Run its task; Goal sessions are named after their Goal. */
function TriggerSource({
  conversationId,
  runId,
  onOpen,
}: {
  conversationId: string;
  runId: string | undefined;
  onOpen: (runId: string, conversationId: string) => void;
}) {
  const [title, setTitle] = useState('');
  useEffect(() => {
    client
      .get(conversationId)
      .then((c) =>
        setTitle(
          c.purpose === 'goal'
            ? t('desktop.chat.namedGoal', { title: String(c.title) })
            : c.purpose === 'history'
              ? t('desktop.chat.nativeChatHistory')
              : t('desktop.chat.mainChat'),
        ),
      )
      .catch(() => setTitle(t('desktop.chat.anotherChat')));
  }, [conversationId]);
  if (!title) return null;
  return runId ? (
    <button className="message-source" onClick={() => onOpen(runId, conversationId)}>
      {t('desktop.chat.messageSourceTitle', { title })}
      {t('desktop.chat.viewTraceSuffix')}
    </button>
  ) : (
    <p className="run-muted">{t('desktop.chat.messageSourceTitle', { title })}</p>
  );
}

export function RunModal({
  run,
  title,
  hideSidechatSystemText = false,
  onClose,
  onOpen,
}: {
  run: ConversationRun;
  title: string;
  hideSidechatSystemText?: boolean;
  onClose: () => void;
  onOpen: (runId: string, conversationId: string) => void;
}) {
  const settings = useContext(SettingsDetailContext);
  const displayText = hideSidechatSystemText ? stripSidechatSystemText : (text: string) => text;
  const dialog = useRef<HTMLDialogElement>(null);
  const backdrop = useBackdropDismiss(onClose);
  const st = runStatus[run.status];
  const active = ['starting', 'running', 'awaiting_approval'].includes(run.status);
  const steps = buildSteps(run).map((step) => ({
    ...step,
    tone: step.failed
      ? 'danger'
      : step.kind === 'end'
        ? st.tone
        : step.kind === 'tool'
          ? step.result
            ? 'success'
            : active
              ? 'active'
              : 'warning'
          : 'neutral',
    state:
      step.kind === 'end'
        ? t(st.text)
        : step.kind === 'tool'
          ? step.failed
            ? t('desktop.chat.failed')
            : step.result
              ? t('desktop.chat.completed')
              : active
                ? t('desktop.chat.inProgress')
                : t('desktop.chat.needsVerification')
          : '',
  }));
  const initialStep =
    steps.find((step) => step.failed && step.call) ??
    steps.find((step) => step.kind === 'tool') ??
    steps[0]!;
  const [selectedKey, setSelectedKey] = useState(initialStep.key);
  const [visibleSteps, setVisibleSteps] = useState(() =>
    Math.max(40, steps.indexOf(initialStep) + 1),
  );
  const step = steps.find((item) => item.key === selectedKey) ?? initialStep;
  const failedStep = steps.filter((item) => item.failed && item.call).at(-1);
  const failureKey =
    (run.failureReason && Object.hasOwn(failureMessages, run.failureReason)
      ? failureMessages[run.failureReason]
      : undefined) ?? (run.status === 'failed' ? failureMessages.runtime_failed : undefined);
  const failureMessage = failureKey && t(failureKey);
  useEffect(() => {
    setSelectedKey(initialStep.key);
    setVisibleSteps(Math.max(40, steps.indexOf(initialStep) + 1));
  }, [run.runId]);
  useEffect(() => {
    if (settings) return;
    const element = dialog.current;
    const previous = document.activeElement;
    element?.showModal();
    return () => {
      element?.close();
      if (previous instanceof HTMLElement) previous.focus();
    };
  }, [settings]);
  const inputs = run.messages.filter((m) => m.role === 'user');
  const count = (value: number) => value.toLocaleString(desktopLanguage());
  const content = (
    <>
      <header className="run-modal-head">
        {!settings && <h2 data-ui-tooltip={title}>{title}</h2>}
        <RunStatusChip tone={st.tone} label={t(st.text)} />
        <div className="run-modal-actions">
          <small>{duration(run.startedAt, run.endedAt)}</small>
          {!settings && (
            <IconButton label={t('desktop.chat.close')} icon="close" onClick={onClose} />
          )}
        </div>
      </header>
      {run.tokenUsage && (
        <div className="run-usage">
          <strong>
            {t('desktop.timeline.usage', { total: count(run.tokenUsage.totalTokens) })}
          </strong>
          <span>
            {t('desktop.timeline.inputTokens', { value: count(run.tokenUsage.inputTokens) })}
            {run.tokenUsage.cachedInputTokens !== undefined &&
              run.tokenUsage.cachedInputTokens > 0 && (
                <small>
                  {t('desktop.timeline.cachedTokens', {
                    value: count(run.tokenUsage.cachedInputTokens),
                  })}
                </small>
              )}
          </span>
          <span>
            {t('desktop.timeline.outputTokens', { value: count(run.tokenUsage.outputTokens) })}
            {run.tokenUsage.reasoningOutputTokens !== undefined &&
              run.tokenUsage.reasoningOutputTokens > 0 && (
                <small>
                  {t('desktop.timeline.reasoningTokens', {
                    value: count(run.tokenUsage.reasoningOutputTokens),
                  })}
                </small>
              )}
          </span>
        </div>
      )}
      <div className="run-inspector">
        <nav className="run-timeline-scroll" aria-label={t('desktop.timeline.steps')}>
          <ol className="run-timeline">
            {steps.slice(0, visibleSteps).map((item, index) => (
              <li key={item.key} className="timeline-step">
                <button
                  type="button"
                  className="timeline-select"
                  aria-current={item.key === step.key ? 'step' : undefined}
                  aria-controls="run-step-detail"
                  onClick={() => setSelectedKey(item.key)}
                  onKeyDown={(event) => {
                    const next =
                      event.key === 'ArrowDown'
                        ? index + 1
                        : event.key === 'ArrowUp'
                          ? index - 1
                          : event.key === 'Home'
                            ? 0
                            : event.key === 'End'
                              ? Math.min(steps.length, visibleSteps) - 1
                              : undefined;
                    if (next === undefined) return;
                    event.preventDefault();
                    if (next < 0 || next >= Math.min(steps.length, visibleSteps)) return;
                    setSelectedKey(steps[next]!.key);
                    event.currentTarget
                      .closest('ol')
                      ?.querySelectorAll<HTMLButtonElement>('.timeline-select')
                      [next]?.focus();
                  }}
                >
                  <span className="timeline-node" aria-hidden="true">
                    {index + 1}
                  </span>
                  <span className="timeline-heading">
                    <span className="timeline-meta">
                      <span className="timeline-category">
                        {t(`desktop.timeline.${item.kind}`)}
                      </span>
                      {item.state && (
                        <span className={'timeline-state ' + item.tone}>{item.state}</span>
                      )}
                    </span>
                    <strong>{item.label}</strong>
                    {item.call && <small>{item.call.name}</small>}
                  </span>
                </button>
              </li>
            ))}
          </ol>
          {steps.length > visibleSteps && (
            <ScrollLoader onLoad={() => setVisibleSteps((value) => value + 40)} />
          )}
        </nav>
        <section
          className="run-step-detail"
          id="run-step-detail"
          key={step.key}
          aria-labelledby="run-step-title"
        >
          <header className="run-step-heading">
            <div>
              <span className="timeline-category">{t(`desktop.timeline.${step.kind}`)}</span>
              <h3 id="run-step-title">{step.label}</h3>
              {step.call && <code>{step.call.name}</code>}
            </div>
            {step.state && <RunStatusChip tone={step.tone} label={step.state} />}
          </header>
          {step.kind === 'start' && (
            <div className="run-step-prose">
              {run.trigger.kind === 'event' ? (
                <TriggerEvents batchId={run.trigger.sourceId} />
              ) : run.trigger.kind === 'session' ? (
                <>
                  <TriggerSource
                    conversationId={run.trigger.conversationId}
                    runId={run.trigger.runId}
                    onOpen={onOpen}
                  />
                  <div className="trigger-text">{run.trigger.summary}</div>
                </>
              ) : (
                inputs.flatMap((m) =>
                  m.content.map((c, i) =>
                    c.type === 'text' ? (
                      <div key={m.id + i}>{paragraphs(displayText(c.text))}</div>
                    ) : null,
                  ),
                )
              )}
            </div>
          )}
          {step.kind === 'text' && (
            <MessageMarkdown
              text={displayText(step.text ?? '')}
              conversationId={run.conversationId}
              runId={run.runId}
            />
          )}
          {step.kind === 'tool' && step.call && (
            <>
              <section className="tool-payload">
                <h4>{t('desktop.chat.parameters')}</h4>
                {step.call.arguments ? (
                  <pre className="run-code">{step.call.arguments}</pre>
                ) : (
                  <p className="run-muted">{t('desktop.timeline.noParameters')}</p>
                )}
              </section>
              <section className="tool-payload">
                <h4>{t('desktop.chat.toolResult')}</h4>
                {step.result?.content ? (
                  <pre className={'run-code' + (step.failed ? ' failed' : '')}>
                    {step.result.content}
                  </pre>
                ) : (
                  <p className="run-muted">
                    {step.result
                      ? step.failed
                        ? t('desktop.chat.callFailedSentence')
                        : t('desktop.chat.completedSentence')
                      : active
                        ? t('desktop.chat.inProgressSentence')
                        : t('desktop.chat.needsVerificationSentence')}
                    {t('desktop.chat.toolDetailsUnavailable')}
                  </p>
                )}
              </section>
            </>
          )}
          {step.kind === 'end' && (
            <div className="run-step-prose">
              {failureMessage && <p className="runtime-error">{failureMessage}</p>}
              {step.final ? (
                <MessageMarkdown
                  text={displayText(step.text ?? '')}
                  conversationId={run.conversationId}
                  runId={run.runId}
                />
              ) : (
                <>
                  {!failureMessage && <p className="run-muted">{t(st.text)}</p>}
                  {failedStep && (run.status === 'unknown_outcome' || run.status === 'failed') && (
                    <p className="run-fail-note">
                      {failedStep.label}：{toolFailure(undefined, failedStep.result?.content)}
                    </p>
                  )}
                </>
              )}
            </div>
          )}
        </section>
      </div>
    </>
  );
  if (settings)
    return (
      <Drawer title={title} onClose={onClose} className="settings-run-detail">
        {content}
      </Drawer>
    );
  return (
    <dialog
      ref={dialog}
      className="run-modal"
      aria-label={t('desktop.chat.runDetails')}
      onCancel={(event) => {
        event.preventDefault();
        event.stopPropagation();
        onClose();
      }}
      {...backdrop}
    >
      {content}
    </dialog>
  );
}

/** 首屏和每次上滑加载的消息条数。 */
const historyPage = 200;

function chatApprovals(chat: ChatSnapshot | undefined) {
  const pending = new Map<string, import('@hi-harness/contracts').RuntimeApproval>();
  if (chat?.status === 'awaiting_approval') {
    for (const { runId, event } of chat.events) {
      if (runId !== chat.runId) continue;
      if (event.type === 'approval_required') pending.set(event.approvalRef, event.request);
      if (event.type === 'approval_resolved') pending.delete(event.approvalRef);
    }
  }
  return [...pending.values()];
}

export type AttentionNavigation = Pick<
  AttentionItem,
  'kind' | 'conversationId' | 'messageId' | 'runId' | 'approvalId'
>;

// Only the initiating view owns the automatic send. Model context follows the text it describes.
export type MainDraftRequest = DraftPrefill & {
  submitId?: string | undefined;
  expectedDraft?: ComposerDraft | undefined;
  conversationId?: string | undefined;
};

const missingAssistant = Symbol('missingAssistant');
type ChatError = string | { key: MessageKey };
const errorText = (error: ChatError) => (typeof error === 'string' ? error : t(error.key));

function NoAssistantToast({
  storageKey,
  openSettings,
}: {
  storageKey: string;
  openSettings(): void;
}) {
  const [dismissed, setDismissed] = useState(() => localStorage.getItem(storageKey) === '1');
  const dismiss = useCallback(() => {
    localStorage.setItem(storageKey, '1');
    setDismissed(true);
  }, [storageKey]);
  if (dismissed) return null;
  return (
    <div className="chat-runtime-toast">
      <FeedbackToast
        description={t('desktop.chat.noAssistantHint')}
        action={{
          children: t('desktop.chat.runtimeSettingsAction'),
          onPress: openSettings,
        }}
        blocking
        onDismiss={dismiss}
      >
        {t('desktop.chat.noAssistantTitle')}
      </FeedbackToast>
    </div>
  );
}

export function ChatView({
  scopeKey,
  agentName,
  archiveRequest,
  renderArchive,
  onOpenSettings,
  harnessRevision,
  initialDraft,
  composerDrafts,
  draftAddition,
  onDraftAdditionConsumed,
  onDraftChange,
  goal,
  onOpenGoal,
  onOpenSidechat,
  onOpenSidechatById,
  navigationGuard,
  goalState,
  initialChat,
  initialUnreadId,
  seenMessages,
  openingMessage,
  preferCodex = false,
  openingKey,
  pluginChat,
  recommendations,
  composerAccessory,
  hidden,
  onMessageSubmitted,
  embedded,
  onLatestAssistantMessageChange,
  modelSettingsContainer,
  runtimeSettingsContainer,
  renderRuntimeSettings,
  modelSettingsRevision,
  attention,
  companionDeliveryId,
  readsPaused,
  onAttentionHandled,
  onStartupReadyChange,
  onLaunchContentReadyChange,
  deferModelCatalog = false,
  desktopMain = false,
  defaultConnectionRevision = 0,
}: {
  scopeKey: string;
  agentName: string;
  archiveRequest?: { id: number; manage: boolean } | undefined;
  renderArchive?(
    manage: boolean,
    onDiscuss: (text: string) => void,
    onClose: () => void,
  ): ReactNode;
  onOpenSettings(page: 'models' | 'runtime'): void;
  harnessRevision: number;
  goal?: { goalId: string; title: string };
  onOpenGoal?(): void;
  onOpenSidechat?(snapshot: ChatSnapshot): void;
  onOpenSidechatById?(conversationId: string): Promise<void>;
  navigationGuard?: NavigationIntentGuard;
  goalState?: GoalSummary['state'];
  initialChat?: ChatSnapshot;
  initialUnreadId?: string | undefined;
  seenMessages?: Map<string, SeenMessage>;
  composerDrafts?: ConversationDrafts;
  initialDraft?: MainDraftRequest | undefined;
  draftAddition?: { text: string } | undefined;
  onDraftAdditionConsumed?(addition: { text: string }): void;
  onDraftChange?(previous: MainDraftRequest, next?: MainDraftRequest): void;
  openingMessage?: ReactNode;
  preferCodex?: boolean;
  openingKey?: string | undefined;
  pluginChat?: Pick<ComponentProps<typeof PluginSurface>, 'session' | 'navigate'> & {
    items: readonly PluginUiView[];
  };
  recommendations?: ReactNode;
  composerAccessory?: ReactNode;
  hidden?: boolean;
  onMessageSubmitted?(): void;
  embedded?: {
    historyOpen: boolean;
    onHistoryChange(open: boolean): void;
    backToChat: boolean;
  };
  onLatestAssistantMessageChange?: ((text: string) => void) | undefined;
  modelSettingsContainer?: HTMLElement | null;
  runtimeSettingsContainer?: HTMLElement | null;
  renderRuntimeSettings?(selection: RuntimeSelection): ReactNode;
  modelSettingsRevision: number;
  attention?: AttentionNavigation | undefined;
  companionDeliveryId?: string | undefined;
  readsPaused?: boolean;
  onAttentionHandled?(target: AttentionNavigation): void;
  onStartupReadyChange?(ready: boolean): void;
  onLaunchContentReadyChange?(ready: boolean): void;
  deferModelCatalog?: boolean;
  desktopMain?: boolean;
  defaultConnectionRevision?: number;
}) {
  const controlPrefix = goal ? goal.goalId + '-' : '';
  const [avatarReady, setAvatarReady] = useState(false);
  const [profiles, setProfiles] = useState<ChatProfile[]>([]),
    [profileId, setProfileId] = useState(initialChat?.profileId ?? ''),
    [catalogRevision, setCatalogRevision] = useState(0),
    [chat, setChat] = useState<ChatSnapshot | undefined>(initialChat),
    [quote, setQuote] = useState<{ input: MessageQuoteInput; preview: MessageQuote }>(),
    [error, setError] = useState<ChatError>(''),
    [runtimeFailure, setRuntimeError] = useState<ChatError | typeof missingAssistant>(''),
    [showRuntimeErrorInChat, setShowRuntimeErrorInChat] = useState(true),
    [switching, setSwitching] = useState(false),
    [pendingRuntime, setPendingRuntime] = useState<ChatProfile | null>(null),
    [switchingPermission, setSwitchingPermission] = useState(false),
    [fullConfirm, setFullConfirm] = useState(false),
    [refreshing, setRefreshing] = useState(false),
    [watchVersion, setWatchVersion] = useState(0),
    /** 当前会话已加载的最近消息条数；换会话回到默认。 */
    historyLimit = useRef({ conversationId: '', limit: historyPage }),
    [syncState, setSyncState] = useState<SyncState>('connecting'),
    [syncError, setSyncError] = useState(''),
    [slowProgress, setSlowProgress] = useState(false),
    [panelOpen, setPanelOpen] = useState(false),
    [stopping, setStopping] = useState(false),
    [panelTab, setPanelTab] = useState<'runs' | 'schedules' | 'archive'>('runs'),
    [previewSelection, setPreviewSelection] = useState<{
      conversationId: string;
      artifact: ChatPreview;
    }>(),
    [allRuns, setAllRuns] = useState(Boolean(embedded)),
    [visibleRunCount, setVisibleRunCount] = useState(30),
    [runId, setRunId] = useState(''),
    /** Set when the opened Run belongs to another conversation, e.g. a Goal update. */
    [runConversation, setRunConversation] = useState(''),
    [heldBatch, setHeldBatch] = useState(''),
    [run, setRun] = useState<ConversationRun>();
  const editingRuntime = Boolean(modelSettingsContainer || runtimeSettingsContainer);
  useEffect(() => {
    // A probe can finish after Settings closes. Its warning stays with Settings.
    if (editingRuntime) setShowRuntimeErrorInChat(false);
  }, [editingRuntime]);
  const unavailableKey = 'hh.missingAssistant.dismissed:' + scopeKey;
  const runtimeError =
    runtimeFailure === missingAssistant ? t('desktop.chat.noAssistant') : errorText(runtimeFailure);
  const runsOpen = embedded?.historyOpen ?? panelOpen;
  const setRunsOpen = embedded?.onHistoryChange ?? setPanelOpen;
  const chatError =
    errorText(error) ||
    (showRuntimeErrorInChat && runtimeFailure !== missingAssistant ? runtimeError : '');
  const historyKind = chat?.purpose === 'history' ? chat.kind : undefined;
  const permissions = chat?.kind === 'antigravity' ? antigravityPermissionLabels : permissionLabels;
  const runHistoryList = useRef<HTMLDivElement>(null);
  useEffect(() => {
    setVisibleRunCount(30);
    if (runHistoryList.current) runHistoryList.current.scrollTop = 0;
  }, [chat?.conversationId, allRuns]);
  const [speechActive, setSpeechActive] = useState(false);
  const sending = useRef(false);
  const [submittedMessages, setSubmittedMessages] = useState<SubmittedMessage[]>([]);
  const [sendPending, setSendPending] = useState(false);
  const selectedProfile = profiles.find((profile) => profile.profileId === profileId);
  const identity = desktopIdentity();
  const favorites = useModelFavorites(identity);
  const directory = useRuntimeCatalogs(
    client,
    identity,
    harnessRevision,
    modelSettingsRevision,
    catalogRevision,
  );
  // Pre-warm selectable runtime directory metadata in the background once chat loads so opening
  // the picker never blocks on installation probing (view=selection acquires no runtime connections).
  const directoryWarmId = !historyKind ? chat?.conversationId : undefined;
  useEffect(() => {
    if (!directoryWarmId) return;
    void directory.loadSelectableProfiles();
  }, [directoryWarmId, directory.loadSelectableProfiles]);
  const activeCatalog = directory.catalogs.get(profileId);
  const selectableProfiles = useMemo(() => {
    const combined = new Map(
      (directory.profiles ?? (selectedProfile ? [selectedProfile] : [])).map((item) => [
        item.profileId,
        item,
      ]),
    );
    if (selectedProfile) combined.set(profileId, selectedProfile);
    else if (chat?.kind && profileId && !combined.has(profileId))
      combined.set(profileId, {
        profileId,
        kind: chat.kind,
        hostId: '',
        availability: 'unavailable',
      });
    return [...combined.values()];
  }, [directory.profiles, profileId, selectedProfile, chat?.kind]);
  const rawModels =
    chat?.kind === 'codex' && activeCatalog?.error ? [] : (activeCatalog?.items ?? []);
  const models = runtimeModelChoices(rawModels, historyKind ?? selectedProfile?.kind ?? chat?.kind);
  const listedModel = currentModelChoice(models, chat?.model, chat?.kind);
  const selectedModelKey = listedModel
    ? modelKey(listedModel)
    : chat?.model
      ? modelKey(chat.model)
      : '';
  const listedSelection = Boolean(listedModel);
  const canUseModel = Boolean(
    active(chat) ||
      (historyKind && historyKind !== 'pi' && historyKind !== 'codex' && !models.length) ||
      (chat?.model &&
        (listedModel ? listedModel.available !== false : !historyKind && chat.kind !== 'codex')),
  );
  const chatRef = useRef<ChatSnapshot | undefined>(initialChat);
  const selectionPending = useRef(false);
  const [optimisticExecution, setOptimisticExecution] = useState<{
    conversationId: string;
    profileId: string;
    kind: string;
    model?: RuntimeModelSelection | null;
  } | null>(null);
  const queuedExecution = useRef<
    | {
        patch: ExecutionSelectionPatch;
        reportError: (message: ChatError) => void;
        resolve: (ok: boolean) => void;
      }
    | undefined
  >(undefined);
  const viewVersion = useRef(0);
  const refreshVersion = useRef(0);
  const previousHarnessRevision = useRef(harnessRevision);
  const previousDefaultConnectionRevision = useRef(defaultConnectionRevision);
  const profilesRequest = useRef<{
    profileId: string | undefined;
    result: Promise<ChatProfile[]>;
  } | null>(null);
  const mounted = useRef(false);
  const draftKey = chat?.conversationId;
  const [composingText, setComposingText] = useState(false);
  const [localDrafts] = useState(() => new ConversationDrafts());
  const drafts = (draftKey && composerDrafts) || localDrafts;
  const key = draftKey ?? '';
  const readDraft = () => drafts.get(key);
  const composer = useSyncExternalStore(drafts.subscribe, readDraft);
  const { text: draft, attachments, references } = composer;
  useLayoutEffect(() => {
    if (!window.__hhInstalledWindows || !draftKey || goal || initialChat || hidden) return;
    const revision = desktopIdentity();
    window.__hhWindowsChatDraft = () =>
      drafts.hasDraftOutside(draftKey) ? null : snapshotWindowsChat(document, revision, draft);
    return () => {
      delete window.__hhWindowsChatDraft;
    };
  }, [draftKey, drafts, draft, goal, initialChat, hidden]);
  useLayoutEffect(() => {
    const pending = localDrafts.get('');
    if (!draftKey || pending === emptyComposerDraft) return;
    const saved = drafts.get(draftKey);
    drafts.set(draftKey, {
      ...applyPrefill(saved, pending),
      attachments: [...saved.attachments, ...pending.attachments],
      references: [...saved.references, ...pending.references],
    });
    localDrafts.set('', emptyComposerDraft);
  }, [draftKey, drafts, localDrafts]);
  const requestRef = useRef(initialDraft);
  const lastIncomingRequest = useRef(initialDraft);
  useLayoutEffect(() => {
    // Only a new request from the caller can replace the one consumed locally.
    if (lastIncomingRequest.current === initialDraft) return;
    lastIncomingRequest.current = initialDraft;
    requestRef.current = initialDraft;
  }, [initialDraft]);
  function changeRequest(next?: MainDraftRequest) {
    const previous = requestRef.current;
    if (previous) {
      requestRef.current = next;
      onDraftChange?.(previous, next);
    }
  }
  function invalidatePendingSubmit() {
    pendingInput.current = undefined;
    const request = requestRef.current;
    if (request?.submitId && (!request.conversationId || request.conversationId === draftKey))
      changeRequest(request.conversationId ? undefined : { ...request, submitId: undefined });
  }
  function setDraft(text: string) {
    const current = readDraft();
    if (text === current.text) return;
    invalidatePendingSubmit();
    drafts.set(key, { ...current, text });
  }
  function setAttachments(update: (previous: Attachment[]) => Attachment[]) {
    invalidatePendingSubmit();
    const current = readDraft();
    drafts.set(key, { ...current, attachments: update(current.attachments) });
  }
  function setReferences(
    update: (previous: PreparedSessionReference[]) => PreparedSessionReference[],
  ) {
    const current = readDraft();
    const next = update(current.references);
    if (
      next.length === current.references.length &&
      next.every((ref, i) => ref === current.references[i])
    )
      return;
    invalidatePendingSubmit();
    drafts.set(key, { ...current, references: next });
  }
  const subscription = useRef<ChatSubscription | undefined>(undefined);
  const writerStatusId = useId();
  const goalStatusId = useId();
  const pendingInput = useRef<
    | {
        conversationId: string;
        text: string;
        clientMessageId: string;
        quote?: MessageQuoteInput;
        displayText?: string;
        references?: import('@hi-harness/contracts').MessageReference[];
      }
    | undefined
  >(undefined);
  const persona = useRef<HTMLButtonElement>(null);
  const composerInput = useRef<ReferenceComposerHandle>(null);
  const sessionRefs = useSessionReferences(
    draftKey,
    chat?.profileId,
    draft,
    setDraft,
    references,
    setReferences,
    composerInput,
    controlPrefix,
    !chat || !chat.canSend,
    () => void chooseFilesFromMention(),
    invalidatePendingSubmit,
    () => onOpenSettings('runtime'),
  );
  const [petGreeting, setPetGreeting] = useState(0);
  const submittedDraft = useRef('');
  const appliedAddition = useRef<typeof draftAddition>(undefined);
  chatRef.current = chat;
  const purpose = goal ? 'goal' : chat?.purpose === 'history' ? 'history' : 'main';
  function reportSettingsError(message: ChatError) {
    setShowRuntimeErrorInChat(false);
    setRuntimeError(message);
  }
  async function open(
    profile: string,
    reportError: (message: ChatError) => void,
    model?: RuntimeModelSelection | null,
    permission?: RuntimePermission,
    runtimeSwitch?: { target: ChatProfile; checkReady(): Promise<boolean> },
  ) {
    if (selectionPending.current || (goal && !chatRef.current)) return;
    const version = viewVersion.current;
    const identity = desktopIdentity();
    selectionPending.current = true;
    setSwitching(true);
    if (runtimeSwitch) setPendingRuntime(runtimeSwitch.target);
    setSwitchingPermission(permission !== undefined);
    reportError('');
    const previousProfileId = profileId;
    if (runtimeSwitch) {
      // Optimistically reflect target harness immediately; roll back on error.
      setProfileId(profile);
    }
    try {
      if (runtimeSwitch && runtimeSwitch.target.availability !== 'ready') {
        const ready = await withinSwitchLimit(runtimeSwitch.checkReady());
        if (identity !== desktopIdentity() || version !== viewVersion.current) return;
        if (!ready) {
          setProfileId(previousProfileId);
          reportError(t('desktop.chat.selectedAssistantUnavailable'));
          return;
        }
      }
      if (
        runtimeSwitch?.target.kind === 'codex' &&
        runtimeSwitch.target.desktopDefaultConnection &&
        runtimeSwitch.target.availability !== 'ready'
      ) {
        const healthy = await withinSwitchLimit(checkCodexHealth());
        if (desktopIdentity() !== identity || version !== viewVersion.current) return;
        if (healthy === false) {
          setProfileId(previousProfileId);
          reportError(t('desktop.chat.codexFixFirst'));
          return;
        }
      }
      const current = chatRef.current;
      const next = current
        ? await withinSwitchLimit(
            client.selectRuntime(current.conversationId, {
              profileId: profile,
              ...(model !== undefined ? { model } : {}),
              ...(permission !== undefined ? { permission } : {}),
            }),
          )
        : await client.main(profile);
      if (identity !== desktopIdentity() || version !== viewVersion.current) return;
      if (next.profileId !== profile) throw new Error('runtime_profile_mismatch');
      chatRef.current = next;
      setProfileId(next.profileId);
      setChat(next);
      localStorage.removeItem(unavailableKey);
      setRuntimeError('');
      if (runtimeSwitch && next.purpose === 'history')
        window.dispatchEvent(new Event('hh-sidechats-changed'));
      if (runtimeSwitch)
        setProfiles((current) => [
          ...current.filter((item) => item.profileId !== profile),
          { ...runtimeSwitch.target, availability: 'ready' },
        ]);
      return next;
    } catch (error) {
      if (version === viewVersion.current) {
        if (runtimeSwitch) setProfileId(previousProfileId);
        reportError({
          key:
            error instanceof SwitchTimeout
              ? 'desktop.chat.switchTimedOut'
              : error instanceof Error && error.message === 'model_switch_busy'
                ? 'desktop.chat.modelSwitchBusy'
                : 'desktop.chat.switchFailed',
        });
      }
    } finally {
      if (version === viewVersion.current) {
        selectionPending.current = false;
        setSwitching(false);
        setPendingRuntime(null);
        setSwitchingPermission(false);
        // Re-read the committed state: a timed-out switch may still have applied.
        subscription.current?.refresh();
      }
    }
  }
  const waitingForStartupChat = deferModelCatalog && (!chat || Boolean(chat.model));
  const selectedProfileReady =
    !desktopMain ||
    profiles.some((profile) => profile.profileId === profileId && profile.availability === 'ready');
  useEffect(() => {
    if (
      waitingForStartupChat ||
      !selectedProfileReady ||
      !profileId ||
      (hidden && !modelSettingsContainer)
    )
      return;
    void directory.ensureCatalog(profileId);
  }, [
    profileId,
    selectedProfileReady,
    waitingForStartupChat,
    hidden,
    modelSettingsContainer,
    modelSettingsRevision,
    catalogRevision,
    directory.ensureCatalog,
  ]);
  useEffect(() => {
    if (
      !hidden &&
      historyKind &&
      chat &&
      !chat.model &&
      activeCatalog &&
      !activeCatalog.error &&
      activeCatalog.items.some((item) => item.available !== false)
    ) {
      void open(chat.profileId, setError);
    }
  }, [hidden, historyKind, chat?.conversationId, chat?.model, activeCatalog]);
  function loadProfiles(profileId?: string) {
    const pending = profilesRequest.current;
    if (pending && pending.profileId === profileId) return pending.result;
    const result = readChatProfiles(client, profileId).finally(() => {
      if (profilesRequest.current?.result === result) profilesRequest.current = null;
    });
    profilesRequest.current = { profileId, result };
    return result;
  }
  function openingPage(next: ChatSnapshot) {
    return initialUnreadId && initialChat && historyLimit.current.limit === historyPage
      ? retainOpeningPage(initialChat, next)
      : next;
  }
  async function refresh() {
    const version = ++refreshVersion.current;
    const view = viewVersion.current;
    setRefreshing(true);
    if (!chatRef.current) setSyncState('connecting');
    setShowRuntimeErrorInChat(!editingRuntime);
    setRuntimeError((previous) => (previous === missingAssistant ? previous : ''));
    try {
      let restored = false;
      if (chatRef.current?.purpose === 'history') {
        const profilesResult = loadProfiles(chatRef.current.profileId).catch(() => []);
        const fresh = await client.get(
          chatRef.current.conversationId,
          historyLimit.current.limit,
          initialUnreadId && historyLimit.current.limit === historyPage
            ? { paged: true }
            : undefined,
        );
        if (!fresh) throw new Error('native_conversation_unavailable');
        const snapshot = openingPage(fresh);
        if (mounted.current && version === refreshVersion.current && view === viewVersion.current) {
          chatRef.current = snapshot;
          setChat(snapshot);
          subscription.current?.refresh();
        }
        const items = await profilesResult;
        if (mounted.current && version === refreshVersion.current && view === viewVersion.current) {
          setProfiles(items);
        }
        return;
      }
      const existing = chatRef.current;
      const conversation =
        existing || (!goal && profileId)
          ? undefined
          : goal
            ? await client.goalConversationInfo(goal.goalId)
            : await client.mainConversation();
      if (!mounted.current || version !== refreshVersion.current || view !== viewVersion.current)
        return;
      const requestedId =
        existing?.profileId || conversation?.runtimeProfileId || profileId || undefined;
      const [initial, saved] = await Promise.all([
        loadProfiles(requestedId),
        conversation?.runtimeProfileId ? client.get(conversation.conversationId) : undefined,
      ]);
      // Before the PA has chosen a profile, read the service fallback without pinning a Goal.
      const snapshot =
        goal && conversation && !conversation.runtimeProfileId && initial.length
          ? await client.get(conversation.conversationId)
          : saved;
      if (
        !mounted.current ||
        version !== refreshVersion.current ||
        view !== viewVersion.current ||
        selectionPending.current
      )
        return;
      const { items, target, selectedId } = await resolveChatProfiles(
        loadProfiles,
        initial,
        requestedId,
        snapshot?.profileId,
        desktopMain,
        preferCodex,
      );
      if (!mounted.current || version !== refreshVersion.current || view !== viewVersion.current)
        return;
      const currentProfileId = chatRef.current?.profileId;
      if (selectionPending.current || (currentProfileId && currentProfileId !== selectedId)) return;
      if (snapshot) {
        chatRef.current = snapshot;
        setChat(snapshot);
        setProfileId(snapshot.profileId);
        restored = true;
      }
      if (!chatRef.current) setSyncState('connected');
      setProfiles(items);
      if (target?.availability === 'ready') localStorage.removeItem(unavailableKey);
      if (selectedId || target) setRuntimeError('');
      if (selectedId && !profileId) setProfileId(selectedId);
      if (
        target?.desktopDefaultConnection &&
        target.availability !== 'ready' &&
        !target.connectionFailure
      ) {
        setProfileId(target.profileId);
        void client.startDesktopDefault(false).then(
          (status) => {
            if (
              !mounted.current ||
              version !== refreshVersion.current ||
              view !== viewVersion.current ||
              selectionPending.current ||
              (chatRef.current && chatRef.current.profileId !== target.profileId)
            )
              return;
            setProfiles((current) =>
              current.map((profile) => (profile.profileId === status.profileId ? status : profile)),
            );
            if (status.availability === 'ready') {
              setRuntimeError('');
              if (!goal && !chatRef.current?.model) void open(status.profileId, setRuntimeError);
            } else if (!status.recovering) {
              setRuntimeError(
                status.unavailableReason ?? t('desktop.chat.selectedAssistantUnavailable'),
              );
            }
          },
          () => {
            if (
              mounted.current &&
              version === refreshVersion.current &&
              view === viewVersion.current &&
              !selectionPending.current &&
              (!chatRef.current || chatRef.current.profileId === target.profileId)
            )
              setRuntimeError(t('desktop.chat.selectedAssistantUnavailable'));
          },
        );
        return;
      }
      const selected = target?.availability === 'ready' ? target : undefined;
      if (!selectedId && !selected) setRuntimeError(missingAssistant);
      if (
        !goal &&
        selected &&
        (chatRef.current?.profileId !== selected.profileId || !chatRef.current.model)
      ) {
        await open(selected.profileId, setRuntimeError);
      } else {
        if (selectedId && !selected)
          setRuntimeError(
            target?.unavailableReason ?? t('desktop.chat.selectedAssistantUnavailable'),
          );
        if (!restored) {
          if (syncState === 'disconnected') setWatchVersion((version) => version + 1);
          else subscription.current?.refresh();
          setCatalogRevision((revision) => revision + 1);
        }
      }
    } catch {
      if (!mounted.current || version !== refreshVersion.current || view !== viewVersion.current)
        return;
      if (chatRef.current) {
        setSyncError(t('desktop.chat.localServiceRetry'));
      } else {
        setSyncState('disconnected');
        setRuntimeError(t('desktop.chat.localServiceUnavailable'));
      }
    } finally {
      if (mounted.current && version === refreshVersion.current) setRefreshing(false);
    }
  }
  useEffect(() => {
    mounted.current = true;
    void refresh();
    return () => {
      mounted.current = false;
      selectionPending.current = false;
      refreshVersion.current++;
      viewVersion.current++;
      subscription.current?.close();
    };
  }, []);
  useEffect(() => {
    if (previousHarnessRevision.current === harnessRevision) return;
    previousHarnessRevision.current = harnessRevision;
    profilesRequest.current = null;
    void refresh();
  }, [harnessRevision]);
  useEffect(() => {
    if (previousDefaultConnectionRevision.current === defaultConnectionRevision) return;
    previousDefaultConnectionRevision.current = defaultConnectionRevision;
    if ((chatRef.current?.profileId || profileId) !== 'codex') return;
    profilesRequest.current = null;
    void refresh();
  }, [defaultConnectionRevision]);
  function applyIncoming() {
    const request = requestRef.current;
    if (!request || request.conversationId) return;
    const current = readDraft();
    const auto = !hasVisibleDraft(current) && !quote && !attachmentBusy && !sessionRefs.preparing;
    if (request.replace) {
      sessionRefs.clear();
      setQuote(undefined);
    }
    const applied = applyPrefill(current, request);
    drafts.set(key, applied);
    sessionRefs.closePicker();
    changeRequest(
      auto && request.submitId && draftKey
        ? { text: '', submitId: request.submitId, conversationId: draftKey, expectedDraft: applied }
        : undefined,
    );
    requestAnimationFrame(() => composerInput.current?.focus());
  }
  useEffect(() => {
    if (!draftKey) return;
    if (initialDraft?.conversationId && initialDraft.conversationId !== draftKey) changeRequest();
    else if (!composingText) applyIncoming();
  }, [initialDraft, draftKey, composingText]);
  function appendText(text: string) {
    const next = appendDraftText(readDraft().text, text);
    setDraft(next);
    sessionRefs.closePicker();
    return next;
  }
  useEffect(() => {
    if (!draftAddition || !draftKey || composingText || appliedAddition.current === draftAddition)
      return;
    appliedAddition.current = draftAddition;
    appendText(draftAddition.text);
    onDraftAdditionConsumed?.(draftAddition);
    requestAnimationFrame(() => composerInput.current?.focus());
  }, [draftAddition, draftKey, composingText]);
  // The docked composer is interactive even when its message timeline is not visible.
  const messagesHidden =
    hidden || Boolean(embedded && (!embedded.backToChat || embedded.historyOpen));
  const conversationVisible = !hidden || Boolean(modelSettingsContainer);
  const needsVisibleSnapshot = useRef(false);
  useEffect(() => {
    if (!conversationVisible) {
      needsVisibleSnapshot.current = true;
      return;
    }
    if (!chat?.conversationId) return;
    // Re-entering a hidden view requests a fresh baseline from the new subscription.
    const cursor = needsVisibleSnapshot.current ? undefined : chat.cursor;
    needsVisibleSnapshot.current = false;
    const version = viewVersion.current;
    let disposed = false;
    const current = () => !disposed && version === viewVersion.current;
    const conversationId = chat.conversationId;
    const watching = client.watch(conversationId, {
      get paged() {
        return !!initialUnreadId && historyLimit.current.limit === historyPage;
      },
      ...(cursor ? { cursor } : {}),
      limit: () =>
        historyLimit.current.conversationId === conversationId
          ? historyLimit.current.limit
          : historyPage,
      onSnapshot(fresh) {
        if (current() && !selectionPending.current) {
          const next = openingPage(fresh);
          if (
            next.purpose === 'history' &&
            (chatRef.current?.title !== next.title ||
              (!chatRef.current?.nativeSessionId && next.nativeSessionId) ||
              (chatRef.current?.status !== next.status &&
                ['failed', 'cancelled', 'unknown_outcome', 'succeeded'].includes(next.status)))
          )
            window.dispatchEvent(new Event('hh-sidechats-changed'));
          const profileChanged = chatRef.current?.profileId !== next.profileId;
          const previousModel = chatRef.current?.model;
          // A replay of the unchanged selection must not dismiss a failed switch.
          if (
            next.model &&
            (profileChanged ||
              !previousModel ||
              modelSelectionKey(next.model) !== modelSelectionKey(previousModel))
          )
            setRuntimeError('');
          chatRef.current = next;
          setChat(next);
          setProfileId(next.profileId);
          setSyncError('');
          if (profileChanged && !historyKind) void refresh();
        }
      },
      onState(state) {
        if (current()) {
          setSyncState(state);
          if (state === 'connected' || state === 'disconnected') setSyncError('');
        }
      },
      onError() {
        if (current()) setSyncError(t('desktop.chat.syncInterrupted'));
      },
    });
    subscription.current = watching;
    return () => {
      disposed = true;
      watching.close();
      if (subscription.current === watching) subscription.current = undefined;
    };
  }, [chat?.conversationId, watchVersion, conversationVisible]);
  useEffect(() => {
    if (hidden || chat?.purpose !== 'history' || chat.kind !== 'codex' || !chat.nativeSessionId)
      return;
    const refreshWriterState = () => {
      if (document.visibilityState === 'visible') subscription.current?.refresh();
    };
    const timer = setInterval(refreshWriterState, 5000);
    window.addEventListener('focus', refreshWriterState);
    document.addEventListener('visibilitychange', refreshWriterState);
    return () => {
      clearInterval(timer);
      window.removeEventListener('focus', refreshWriterState);
      document.removeEventListener('visibilitychange', refreshWriterState);
    };
  }, [chat?.conversationId, chat?.purpose, chat?.kind, chat?.nativeSessionId, hidden]);
  const submittedForChat = submittedMessages.filter(
    (item) => item.conversationId === chat?.conversationId,
  );
  const lastMessage = chat?.messages.at(-1);
  useLayoutEffect(() => {
    if (!messagesHidden && chat?.conversationId && lastMessage && seenMessages) {
      const { id, role, runId } = lastMessage;
      seenMessages.set(chat.conversationId, { id, role, ...(runId && { runId }) });
    }
  }, [messagesHidden, chat?.conversationId, lastMessage, seenMessages]);
  const persistedMessageIds = new Set(chat?.messages.map((message) => message.id));
  const reading = !messagesHidden && !attention && !readsPaused;
  const readMessage = useVisibleReceipts(scopeKey, reading, {
    kind: 'speak',
    conversationId: chat?.conversationId,
  });
  const { messages: displayMessages, remaining } = useMemo(() => {
    const { messages, remaining } = mergeSubmissions(
      chat?.messages ?? [],
      chat?.conversationId,
      submittedMessages,
    );
    return { messages: historyKind ? sidechatDisplayMessages(messages) : messages, remaining };
  }, [chat?.conversationId, chat?.messages, historyKind, submittedMessages]);
  useEffect(() => {
    if (remaining !== submittedMessages)
      setSubmittedMessages((previous) => (previous === submittedMessages ? remaining : previous));
  }, [remaining, submittedMessages]);
  const { rows, mergedRuns } = useMemo(
    () => chatTimeline(displayMessages, chat?.runs ?? [], purpose),
    [displayMessages, chat?.runs, purpose],
  );
  const {
    sequence: latestSequence,
    retrying,
    ended,
  } = useMemo(() => currentRunProgress(chat?.events, chat?.runId), [chat?.events, chat?.runId]);
  const toolNotice = chat && runToolNotice(chat, runToolLabel);
  const currentRun = chat?.runs?.find((run) => run.runId === chat.runId);
  const submittedId = submittedForChat.filter((item) => item.pendingTurn).at(-1)?.clientMessageId;
  const { sidechatRunRows, pendingMessage, replies, hasCurrentFeed, failedTools } = useMemo(
    () =>
      sidechatRunPresentation(
        rows,
        historyKind ? chat?.runs : undefined,
        currentRun,
        historyKind && chat && !chat.backgroundPause
          ? { submittedId, status: chat.status, turnMessageId: chat.turnMessageId }
          : undefined,
      ),
    [
      rows,
      historyKind,
      chat?.runs,
      currentRun,
      submittedId,
      chat?.status,
      chat?.turnMessageId,
      chat?.backgroundPause,
    ],
  );
  useEffect(() => {
    setSlowProgress(false);
    if (chat?.status !== 'starting' && chat?.status !== 'running') return;
    const timer = setTimeout(() => setSlowProgress(true), 15000);
    return () => clearTimeout(timer);
  }, [chat?.conversationId, chat?.runId, chat?.status, latestSequence]);
  const turns = useMemo(
    () => chatNavigationTurns(displayMessages, chat?.runs ?? [], purpose),
    [displayMessages, chat?.runs, purpose],
  );
  const turnIds = new Set(turns.map((turn) => turn.id));
  const waitingForFirstReply =
    (purpose === 'main' || historyKind) &&
    (chat?.status === 'starting' || chat?.status === 'running') &&
    !stopping &&
    !ended &&
    !currentRun?.endedAt &&
    !chat.userInputRequests?.length &&
    (currentRun?.trigger.kind === 'human' ||
      (chat.turnMessageId && turnIds.has(chat.turnMessageId))) &&
    !rows.some(
      ({ message }) =>
        message.role === 'assistant' &&
        chat.runId &&
        (message.source?.runId ?? message.runId) === chat.runId &&
        message.text.trim(),
    );
  const runTitle = (r: ConversationRunSummary) =>
    r.trigger.kind !== 'human'
      ? Object.hasOwn(triggerTitles, r.trigger.kind)
        ? t(triggerTitles[r.trigger.kind])
        : ''
      : ((
          displayMessages.find((m) => m.id === (r.trigger as { messageId: string }).messageId) ??
          displayMessages.find((m) => m.runId === r.runId && m.role === 'user')
        )?.text.split('\n')[0] ?? t('desktop.chat.yourMessage'));
  const runSummary = chat?.runs?.find((r) => r.runId === runId);
  const detailConversationId = runConversation || chat?.conversationId;
  const liveDetailSequence = !runConversation && runId === chat?.runId ? latestSequence : undefined;
  const refreshRunDetail = useRef<(() => void) | undefined>(undefined);
  useEffect(() => {
    if (!detailConversationId || !runId) return;
    let closed = false;
    let busy = false;
    let pending = false;
    let timer: ReturnType<typeof setTimeout>;
    // Fetch immediately on open. Coalesce stream events while a detail read is in flight.
    const refresh = async () => {
      if (busy) {
        pending = true;
        return;
      }
      busy = true;
      try {
        const next = await client.run(detailConversationId, runId);
        if (!closed) setRun(next);
      } catch {
        if (!closed) setError(t('desktop.chat.traceUnavailable'));
      } finally {
        if (!closed) {
          timer = setTimeout(() => {
            busy = false;
            if (pending) {
              pending = false;
              void refresh();
            }
          }, 250);
        }
      }
    };
    refreshRunDetail.current = refresh;
    return () => {
      closed = true;
      clearTimeout(timer);
      refreshRunDetail.current = undefined;
    };
  }, [detailConversationId, runId]);
  useEffect(() => {
    refreshRunDetail.current?.();
  }, [
    detailConversationId,
    runId,
    liveDetailSequence,
    runSummary?.status,
    runSummary?.toolCalls,
    runSummary?.tokenUsage?.totalTokens,
    runSummary?.endedAt,
  ]);
  const openRun = (id: string, conversationId = '') => {
    setRunConversation(conversationId === chat?.conversationId ? '' : conversationId);
    if (id === runId && (conversationId || chat?.conversationId) === detailConversationId)
      refreshRunDetail.current?.();
    setRunId(id);
  };
  const latestReply = useMemo(
    () => latestAssistantReply(rows.map(({ message }) => message)),
    [rows],
  );
  useEffect(() => {
    onLatestAssistantMessageChange?.(latestReply);
  }, [latestReply, onLatestAssistantMessageChange]);
  const slots = useMemo(() => {
    const get = (target: string) =>
      composePluginUi(target, 'slot', [], pluginChat?.items ?? [], desktopLanguage()).items;
    return {
      details: get('chat.run-detail'),
      messages: get('chat.message'),
      opening: get('chat.opening'),
    };
  }, [pluginChat?.items]);
  const [detail, setDetail] = useState<{ pluginId: string; child: string }>();
  const detailItem = slots.details.find((i) => i.plugin?.pluginId === detail?.pluginId);
  const detailData = detail && chat?.extensions?.[detail.pluginId];
  const detailState = useMemo(
    () =>
      detail && chat?.conversationId && detailData !== undefined
        ? {
            conversationId: chat.conversationId,
            data: { child: detail.child, payload: detailData },
            disabled: false,
          }
        : undefined,
    [chat?.conversationId, detail, detailData],
  );
  const projections = useMemo(() => {
    const byRun = new Map<
      string,
      { record: import('@hi-harness/contracts').ChatRunAttachment; pluginId: string }[]
    >();
    const hints = new Map<
      string,
      { runId: string; label: ChatExtensionLabel; pluginId: string }[]
    >();
    const hideSources = new Set<string>();
    for (const slot of slots.details) {
      const pluginId = slot.plugin!.pluginId;
      const data = chat?.runAttachments?.[pluginId];
      if (!data) continue;
      const labels = new Map(data.runs.map((r) => [r.runId, r.label]));
      for (const record of data.runs) {
        const list = byRun.get(record.runId) ?? [];
        list.push({ record, pluginId });
        byRun.set(record.runId, list);
      }
      for (const hint of data.hints) {
        const label = labels.get(hint.runId);
        if (!label) continue;
        const list = hints.get(hint.messageId) ?? [];
        list.push({ runId: hint.runId, label, pluginId });
        hints.set(hint.messageId, list);
      }
      for (const run of data.hideSourceRuns) hideSources.add(run);
    }
    return { byRun, hints, hideSources };
  }, [chat?.runAttachments, slots.details]);
  const localLabel = (label: ChatExtensionLabel) =>
    label.translations?.[desktopLanguage()]?.trim() || label.text;
  const [queryTarget, setQueryTarget] = useState<{ runId: string; messageId: string }>();
  const queryRecord = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!queryTarget || !runsOpen || panelTab !== 'runs') return;
    const row = queryRecord.current;
    const details = row?.closest('.run-history-entry')?.querySelector('details');
    if (details) details.open = true;
    row?.scrollIntoView({ block: 'nearest' });
    row?.focus({ preventScroll: true });
  }, [queryTarget, runsOpen, panelTab]);

  function queryHints(messageId: string) {
    return projections.hints.get(messageId)?.map((record) => (
      <button
        key={record.pluginId + record.runId}
        type="button"
        className="chat-run-hint"
        aria-controls={controlPrefix + 'execution-history'}
        onClick={() => {
          const parent = chat?.runs?.find((run) => run.runId === record.runId);
          if (parent && parent.trigger.kind !== 'human') setAllRuns(true);
          setPreviewSelection(undefined);
          setQueryTarget({ runId: record.runId, messageId });
          setPanelTab('runs');
          setRunsOpen(true);
        }}
      >
        <Icon name="clock" />
        <span>{localLabel(record.label)}</span>
        <Icon name="chevron" />
      </button>
    ));
  }
  const artifactRows = artifactsByMessage(
    rows
      .filter(({ message }) => !message.card && message.origin !== 'event')
      .map(({ message }) => message),
    chat?.artifacts ?? [],
  );
  const conversationId = chat?.conversationId;
  const selectedArtifact =
    !messagesHidden && previewSelection && previewSelection.conversationId === conversationId
      ? previewSelection.artifact
      : undefined;
  const artifactOpener = useRef<HTMLElement | null>(null);
  const artifactClose = useRef<HTMLButtonElement>(null);
  const stopRequested = useRef(false);
  useEffect(() => {
    if (!archiveRequest) return;
    setPreviewSelection(undefined);
    setPanelTab('archive');
    setRunsOpen(true);
  }, [archiveRequest]);
  const profilePopup = runsOpen && Boolean(selectedArtifact);
  const profileSidebar = runsOpen && !embedded && !selectedArtifact;
  const inlineHistory = embedded && runsOpen;
  const historyReplies = useMemo(
    () => (inlineHistory ? assistantRepliesByRun(rows) : undefined),
    [inlineHistory, rows],
  );
  const historyBack = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    if (inlineHistory) {
      setPreviewSelection(undefined);
      setAllRuns(true);
      historyBack.current?.focus({ preventScroll: true });
    }
  }, [inlineHistory]);
  const [mainSidechatIndex, setMainSidechatIndex] = useState<
    readonly import('@hi-harness/contracts').SidechatSummary[]
  >([]);

  useEffect(() => {
    if (purpose !== 'main') return;
    let active = true;
    const load = () => {
      void client
        .sidechats()
        .then((ws) => {
          if (active) setMainSidechatIndex(ws.sessions.filter((s) => !s.archived && !s.external));
        })
        .catch(() => {});
    };
    load();
    window.addEventListener('hh-sidechats-changed', load);
    return () => {
      active = false;
      window.removeEventListener('hh-sidechats-changed', load);
    };
  }, [client, purpose, chat?.messages.length]);

  const openArtifact = useCallback(
    (artifact: ChatPreview) => {
      if (!conversationId) return;
      artifactOpener.current = document.activeElement as HTMLElement | null;
      setRunsOpen(false);
      setPreviewSelection({ conversationId, artifact });
      requestAnimationFrame(() => artifactClose.current?.focus());
    },
    [conversationId],
  );
  const closeArtifact = () => {
    setPreviewSelection(undefined);
    requestAnimationFrame(() => {
      const opener = artifactOpener.current;
      (opener?.isConnected ? opener : persona.current)?.focus();
    });
  };
  const retryTurnId = chat?.status === 'queued' ? chat.retryingPreparationTurnId : undefined;
  const canStop = active(chat) || Boolean(retryTurnId);
  useEffect(() => {
    stopRequested.current = false;
    setStopping(false);
  }, [canStop, chat?.conversationId, chat?.turnMessageId]);
  async function stopExecution() {
    if (!chat || !canStop || stopRequested.current) return;
    const version = viewVersion.current;
    stopRequested.current = true;
    setStopping(true);
    setError('');
    try {
      if (retryTurnId) await client.cancelTurn(chat.conversationId, retryTurnId);
      else await client.interrupt(chat.conversationId);
      // The execution receipt, not the HTTP response, determines the final state.
      if (mounted.current && version === viewVersion.current) subscription.current?.refresh();
    } catch {
      if (mounted.current && version === viewVersion.current) {
        stopRequested.current = false;
        setStopping(false);
        setError(t('desktop.chat.stopUnconfirmed'));
        subscription.current?.refresh();
      }
    }
  }
  const fork = useSidechatFork(client, onOpenSidechat, scopeKey, navigationGuard);
  const cardInputLocked =
    chat?.messages.some(({ card }) => {
      if (!card || card.response || !card.payload.interactionLock?.disableInput) return false;
      const { templateId, initData } = card.payload;
      if (templateId === questionnaireTemplateId)
        return questionnaireSchema.safeParse(initData['questionnaire']).success;
      return templateId === genericFormTemplateId && savedFormSchema.safeParse(initData).success;
    }) ?? false;
  const sourceLabel = (source: NonNullable<ChatSnapshot['messages'][number]['source']>) => {
    if (source.kind === 'goal') return t('desktop.chat.fromGoalTrace');
    const summary = chat?.runs?.find((r) => r.runId === source.runId);
    const trigger = summary?.trigger.kind;
    const title =
      trigger && trigger !== 'human' && Object.hasOwn(triggerTitles, trigger)
        ? t(triggerTitles[trigger])
        : '';
    return title + t('desktop.chat.viewTraceSuffix');
  };
  const quoteJumpVersion = useRef(0);
  async function jumpToQuotedMessage(
    messageId: string,
    behavior: 'smooth' | 'instant' = 'instant',
  ) {
    if (!chat) return;
    const version = viewVersion.current;
    const jump = ++quoteJumpVersion.current;
    const current = () =>
      mounted.current && version === viewVersion.current && jump === quoteJumpVersion.current;
    let view = chat;
    try {
      while (!view.messages.some((m) => m.id === messageId) && view.hasEarlier) {
        const loaded = historyLimit.current;
        const limit =
          (loaded.conversationId === view.conversationId ? loaded.limit : historyPage) +
          historyPage;
        historyLimit.current = { conversationId: view.conversationId, limit };
        view = await client.get(view.conversationId, limit);
        if (!current()) return;
      }
      if (!view.messages.some((m) => m.id === messageId)) {
        setError(t('desktop.chat.originalMessageMissing'));
        return;
      }
      setChat(view);
      requestAnimationFrame(() => {
        if (!current()) return;
        messageList.current?.focusMessage(messageId, behavior);
      });
    } catch {
      if (current()) setError(t('desktop.chat.originalMessageUnavailable'));
    }
  }
  function quoteMessage(input: MessageQuoteInput) {
    const source = displayMessages.find((m) => m.id === input.messageId);
    if (!source) return;
    invalidatePendingSubmit();
    setQuote({
      input,
      preview: {
        mode: input.mode,
        messageId: source.id,
        role: source.role,
        text: input.mode === 'selection' ? input.text : source.text || source.quote?.text || '',
        createdAt: source.createdAt,
      },
    });
    composerInput.current?.focus();
  }
  function removeQuote() {
    invalidatePendingSubmit();
    setQuote(undefined);
  }
  const [attachmentBusy, setAttachmentBusy] = useState(false);
  const attachmentConversation = useRef(chat?.conversationId);
  attachmentConversation.current = chat?.conversationId;
  function addAttachments(files: Attachment[]) {
    if (!files.length) return;
    setAttachments((previous) => [...previous, ...files]);
  }
  async function chooseFilesFromMention() {
    if (attachmentBusy || !chat?.canSend || cardInputLocked) return;
    const conversation = chat.conversationId;
    invalidatePendingSubmit();
    setAttachmentBusy(true);
    try {
      const files = await chooseChatFiles();
      if (mounted.current && attachmentConversation.current === conversation) addAttachments(files);
    } catch {
      if (mounted.current && attachmentConversation.current === conversation)
        setError(t('desktop.chat.attachmentLimits'));
    } finally {
      if (mounted.current) setAttachmentBusy(false);
    }
  }
  async function addFileFromMessage(path: string, source: ChatFileSource) {
    if (attachmentBusy || !chat?.canSend || cardInputLocked || sessionRefs.preparing) return;
    const conversation = chat.conversationId;
    invalidatePendingSubmit();
    setAttachmentBusy(true);
    try {
      const files = await attachmentRequest<Attachment[]>('addFileAttachment', { path, ...source });
      if (mounted.current && attachmentConversation.current === conversation) {
        addAttachments(files);
        composerInput.current?.focus();
      }
    } catch {
      if (mounted.current && attachmentConversation.current === conversation)
        setError(t('desktop.chat.attachmentUnavailable'));
    } finally {
      if (mounted.current) setAttachmentBusy(false);
    }
  }
  async function pasteFiles(files: File[], clipboard = false) {
    if (!files.length) return;
    if (attachmentBusy || !chat?.canSend || cardInputLocked || sessionRefs.preparing) return;
    const conversation = chat?.conversationId;
    invalidatePendingSubmit();
    setAttachmentBusy(true);
    try {
      const saved = await savePastedFiles(files, clipboard);
      if (mounted.current && attachmentConversation.current === conversation) addAttachments(saved);
    } catch (cause) {
      if (mounted.current && attachmentConversation.current === conversation)
        setError(cause instanceof Error ? cause.message : t('desktop.chat.fileReadFailed'));
    } finally {
      if (mounted.current) setAttachmentBusy(false);
    }
  }

  const beforeSubmit = useRef<(() => Promise<void>) | undefined>(undefined);
  const [openingDone, setOpeningDone] = useState('');
  const openingItem =
    openingKey && openingDone !== openingKey && !hidden ? slots.opening[0] : undefined;
  const actionDisabled =
    !chat?.canSend ||
    !!draft.trim() ||
    !!attachments.length ||
    !!sessionRefs.references.length ||
    !!quote ||
    sendPending ||
    cardInputLocked;
  // Only a direct main composer submission can ask the Runtime to install code.
  const updateDraft = pluginUpdateCommand(draft);
  const uninstallDraft = pluginUninstallCommand(draft);
  const packageDraft =
    purpose === 'main' &&
    !composer.contextText &&
    composer.shortcut?.text !== draft &&
    !attachments.length &&
    !sessionRefs.references.length &&
    !quote &&
    Boolean(updateDraft || uninstallDraft || pluginInstallOptions(draft));
  function submitShortcut(text: string, guide: string) {
    if (actionDisabled) return;
    if (canUseModel) {
      void send(text, undefined, guide);
      return;
    }
    invalidatePendingSubmit();
    drafts.set(key, { ...readDraft(), text, shortcut: { text, guide } });
    setError(t('desktop.chat.selectModelFirst'));
    composerInput.current?.focus();
  }
  async function send(
    text = draft,
    clientMessageId?: string,
    contextText = text === composer.shortcut?.text ? composer.shortcut.guide : composer.contextText,
  ) {
    if (stopRequested.current) return;
    const packageCommand = packageDraft && !clientMessageId && !contextText && text === draft;
    const visibleText = [text.trim(), ...attachments.map(attachmentMarkdown)]
      .filter(Boolean)
      .join('\n\n');
    const input = [
      referenceDraftText(visibleText, sessionRefs.references),
      contextText,
      ...sessionRefs.references.map((ref) => ref.contextText),
    ]
      .filter(Boolean)
      .join('\n\n');
    const references = sessionRefs.references.length
      ? sessionRefs.references.map(({ id, title, sourceId, sourceLabel, iconUrl, sourceUrl }) => ({
          id,
          title,
          sourceId,
          sourceLabel,
          ...(iconUrl ? { iconUrl } : {}),
          ...(sourceUrl ? { sourceUrl } : {}),
        }))
      : undefined;
    const displayText = contextText || sessionRefs.references.length ? visibleText : undefined;
    if (sessionRefs.preparing) return;
    if (input.length > 32_000) {
      setError(t('desktop.chat.inputTooLong'));
      return;
    }
    if (
      !chat ||
      (!canUseModel && !packageCommand) ||
      !visibleText ||
      attachmentBusy ||
      sending.current ||
      selectionPending.current ||
      !chat.canSend ||
      cardInputLocked ||
      chat.status === 'starting' ||
      (active(chat) && !chat.runId)
    )
      return;
    if (clientMessageId && submittedDraft.current === clientMessageId) return;
    let submission = pendingInput.current;
    if (
      !submission ||
      (clientMessageId && submission.clientMessageId !== clientMessageId) ||
      submission.conversationId !== chat.conversationId ||
      submission.text !== input ||
      submission.displayText !== displayText ||
      JSON.stringify(submission.references) !== JSON.stringify(references) ||
      JSON.stringify(submission.quote) !== JSON.stringify(quote?.input)
    ) {
      submission = {
        conversationId: chat.conversationId,
        text: input,
        ...(displayText === undefined ? {} : { displayText }),
        ...(references ? { references } : {}),
        ...(quote ? { quote: quote.input } : {}),
        clientMessageId: clientMessageId ?? crypto.randomUUID(),
      };
      pendingInput.current = submission;
    }
    const version = viewVersion.current;
    const current = () => mounted.current && version === viewVersion.current;
    sending.current = true;
    setSendPending(true);
    setError('');
    let shownId: string | undefined;
    try {
      await beforeSubmit.current?.();
      if (!current()) return;
      const latestDraft = readDraft();
      if (chatRef.current?.conversationId !== chat.conversationId) return;
      if (
        stopRequested.current ||
        selectionPending.current ||
        latestDraft !== composer ||
        pendingInput.current !== submission ||
        (clientMessageId && requestRef.current?.submitId !== clientMessageId)
      ) {
        if (pendingInput.current === submission) pendingInput.current = undefined;
        return;
      }
      if (clientMessageId) submittedDraft.current = clientMessageId;
      onMessageSubmitted?.();
      const { conversationId, clientMessageId: submittedId } = submission;
      const localMessage: ChatMessage = {
        id: submittedId,
        clientMessageId: submittedId,
        role: 'user',
        text: visibleText,
        ...(quote ? { quote: quote.preview } : {}),
        ...(references ? { references } : {}),
        createdAt: new Date().toISOString(),
      };
      const status: SubmittedMessage['status'] = packageCommand
        ? {
            pluginProgress: updateDraft?.checkOnly
              ? 'plugins.checkingUpdates'
              : updateDraft
                ? 'plugins.updating'
                : uninstallDraft
                  ? 'plugins.working'
                  : 'plugins.installing',
          }
        : active(chat)
          ? 'desktop.chat.appending'
          : 'desktop.chat.sending';
      const afterId = chatRef.current.messages.at(-1)?.id;
      setSubmittedMessages((previous) => [
        ...previous.filter((item) => item.clientMessageId !== submittedId),
        {
          conversationId,
          clientMessageId: submittedId,
          message: localMessage,
          afterId,
          status,
          pendingTurn: !active(chat) && !packageCommand,
        },
      ]);
      shownId = submittedId;
      drafts.set(key, emptyComposerDraft);
      if (requestRef.current?.expectedDraft === composer) changeRequest();
      sessionRefs.clear();
      setQuote(undefined);
      pendingInput.current = undefined;
      // Prefilled requests with a submit ID are sent by an effect, without a composer action.
      if (!clientMessageId)
        trackQuery({ page: chatPages[purpose], type: active(chat) ? 'follow_up' : 'message' });
      const result = packageCommand
        ? updateDraft
          ? await client.updatePluginsFromChat(conversationId, submission.text, submittedId)
          : uninstallDraft
            ? await client.uninstallPluginFromChat(conversationId, submission.text, submittedId)
            : await client.installPluginFromChat(conversationId, submission.text, submittedId)
        : await client.send(
            conversationId,
            submission.text,
            submittedId,
            submission.displayText,
            submission.references,
            submission.quote,
          );
      if (mounted.current && packageCommand) window.dispatchEvent(new Event('hh-plugins-changed'));
      if (mounted.current && historyKind) window.dispatchEvent(new Event('hh-sidechats-changed'));
      if (!current()) return;
      const confirmed = result.messages.find((message) => message.clientMessageId === submittedId);
      setSubmittedMessages((previous) =>
        confirmed
          ? previous.map((item) =>
              item.clientMessageId === submittedId
                ? { ...item, message: confirmed, status: undefined }
                : item,
            )
          : previous.filter((item) => item.clientMessageId !== submittedId),
      );
      subscription.current?.refresh();
    } catch (cause) {
      if (mounted.current && version === viewVersion.current) {
        const code = cause instanceof Error ? cause.message : '';
        const failure = Object.hasOwn(deliveryErrors, code)
          ? deliveryErrors[code]!
          : packageCommand
            ? 'desktop.chat.pluginCommandError'
            : 'desktop.chat.deliveryUnconfirmed';
        if (!shownId) {
          if (pendingInput.current !== submission) return;
          pendingInput.current = undefined;
          if (clientMessageId && requestRef.current?.submitId === clientMessageId)
            invalidatePendingSubmit();
          if (readDraft() !== composer) return;
          setError({ key: failure });
        } else {
          setSubmittedMessages((previous) =>
            previous.map((item) =>
              item.clientMessageId === shownId
                ? {
                    ...item,
                    pendingTurn: false,
                    status: packageCommand ? { pluginError: failure } : failure,
                  }
                : item,
            ),
          );
        }
        subscription.current?.refresh();
      }
    } finally {
      sending.current = false;
      if (current()) {
        setSendPending(false);
      }
    }
  }
  useEffect(() => {
    const request = requestRef.current;
    if (
      !hidden &&
      !composingText &&
      !switching &&
      !stopping &&
      !cardInputLocked &&
      draftKey &&
      request?.conversationId === draftKey &&
      request.submitId &&
      request.expectedDraft === composer &&
      readDraft() === composer
    )
      void send(draft, request.submitId);
  }, [
    initialDraft,
    composer,
    composingText,
    switching,
    stopping,
    cardInputLocked,
    profiles,
    refreshing,
    chat?.conversationId,
    chat?.model,
    chat?.canSend,
    canUseModel,
    attachmentBusy,
    sessionRefs.preparing,
    chat?.status,
    chat?.runId,
    sendPending,
    hidden,
  ]);
  useEffect(() => {
    setQuote(undefined);
    setDetail(undefined);
    setQueryTarget(undefined);
    setPanelOpen(false);
    stopRequested.current = false;
    setStopping(false);
  }, [chat?.conversationId]);
  useEffect(() => {
    setPreviewSelection(undefined);
    artifactOpener.current = null;
  }, [conversationId, hidden]);
  const pendingApprovals = chatApprovals(chat);
  const waitingInSidechat = historyKind && waitingForFirstReply && !hasCurrentFeed;
  const sidechatAvatar = (
    <span className="sidechat-reply-avatar" aria-hidden="true">
      <Avatar still />
    </span>
  );
  const replyDots = (
    <span className="chat-reply-dots" role="status" aria-label={t('desktop.chat.running')}>
      <span />
      <span />
      <span />
    </span>
  );
  const [approvalBusy, setApprovalBusy] = useState(false);
  async function decide(approvalId: string, decision: 'allow' | 'deny' | 'allow-always') {
    if (!chat || approvalBusy) return;
    setApprovalBusy(true);
    try {
      await client.respondApproval(chat.conversationId, approvalId, decision);
      subscription.current?.refresh();
    } catch {
      setError(t('desktop.chat.approvalUnconfirmed'));
    } finally {
      setApprovalBusy(false);
    }
  }
  /** Right panel: user-started Runs by default; "全部" adds the rest, including Goal Runs that
   *  reported into this chat, which live in their own conversations. */
  const panelRuns = [
    ...(chat?.runs ?? [])
      .filter((r) => allRuns || r.trigger.kind === 'human')
      .map((r) => ({
        runId: r.runId,
        conversationId: chat!.conversationId,
        at: r.startedAt,
        title: runTitle(r),
        source: r.trigger.kind,
        detail: undefined,
        summary: r,
      })),
    ...(allRuns
      ? (chat?.messages ?? []).flatMap((m) =>
          m.source?.kind === 'goal' && m.source.conversationId !== chat?.conversationId
            ? [
                {
                  runId: m.source.runId,
                  conversationId: m.source.conversationId,
                  at: m.createdAt,
                  title: m.text.split('\n')[0]!,
                  source: 'goal' as const,
                  detail: t('desktop.chat.openGoalRun'),
                  summary: undefined,
                },
              ]
            : [],
        )
      : []),
    // wait / record messages held for the next Agent loop have no Run; they open their events.
    ...(allRuns
      ? (chat?.messages ?? []).flatMap((m) =>
          m.source?.kind === 'event'
            ? [
                {
                  runId: '',
                  conversationId: m.id,
                  batchId: m.source.batchId!,
                  at: m.createdAt,
                  title: t('desktop.chat.messageDoesNotNeedAttention'),
                  source: 'event' as const,
                  detail: t('desktop.chat.processNextRun'),
                  summary: undefined,
                },
              ]
            : [],
        )
      : []),
  ].sort((a, b) => b.at.localeCompare(a.at));
  const displayedRunCount = Math.max(
    visibleRunCount,
    panelRuns.findIndex(
      (item) => item.conversationId === chat?.conversationId && item.runId === queryTarget?.runId,
    ) + 1,
  );
  const modelsLoading = !!profileId && (!activeCatalog || activeCatalog.loading);
  const modelsError = activeCatalog?.error;
  const modelPlaceholder = modelsLoading
    ? t('desktop.chat.loading')
    : modelsError || (models.length ? t('desktop.chat.chooseModel') : t('desktop.chat.noModels'));
  const modelOptions = goal
    ? [
        ...(chat?.model && selectedModelKey && !listedSelection
          ? [
              {
                value: modelKey(chat.model),
                label: chat.model.id,
                detail: t('desktop.chat.currentSelection'),
                disabled: true,
              },
            ]
          : []),
        ...models.map((model) => ({
          value: modelKey(model),
          label: model.name,
          detail: [
            model.available === false
              ? model.unavailableReason || t('desktop.chat.unavailable')
              : undefined,
            modelSourceLabel(model),
            model.budgetLabel,
          ]
            .filter(Boolean)
            .join(' / '),
          disabled: model.available === false,
        })),
      ]
    : [];
  function reportPickerError(message: ChatError) {
    setError('');
    setShowRuntimeErrorInChat(true);
    setRuntimeError(message);
  }
  async function selectExecution(
    patch: ExecutionSelectionPatch,
    reportError: (message: ChatError) => void = reportPickerError,
  ): Promise<boolean> {
    const currentChat = chatRef.current;
    if (!currentChat) return false;
    const target = selectableProfiles.find((p) => p.profileId === patch.profileId);
    const crossRuntime = patch.profileId !== currentChat.profileId;
    if (
      crossRuntime &&
      (!target ||
        (currentChat.purpose === 'history' &&
          !currentChat.sidechatRuntimeIds?.includes(patch.profileId)))
    ) {
      reportError(t('desktop.chat.selectedAssistantUnavailable'));
      return false;
    }
    const model = patch.model ? selectRuntimeModel(patch.model) : patch.model;
    const normalizedPatch: ExecutionSelectionPatch = {
      profileId: patch.profileId,
      ...(model !== undefined ? { model } : {}),
    };
    // Reflect the user's choice immediately (0ms) without blocking rapid model -> effort clicks.
    setOptimisticExecution({
      conversationId: currentChat.conversationId,
      profileId: normalizedPatch.profileId,
      kind: target?.kind ?? currentChat.kind,
      ...(model !== undefined ? { model } : {}),
    });
    if (selectionPending.current) {
      queuedExecution.current?.resolve(false);
      return new Promise<boolean>((resolve) => {
        queuedExecution.current = { patch: normalizedPatch, reportError, resolve };
      });
    }
    let activePatch = normalizedPatch;
    let activeReport = reportError;
    let pendingResolve: ((ok: boolean) => void) | undefined;
    let lastOk = false;
    try {
      while (true) {
        const liveChat = chatRef.current;
        if (!liveChat || liveChat.conversationId !== currentChat.conversationId) {
          pendingResolve?.(false);
          queuedExecution.current?.resolve(false);
          queuedExecution.current = undefined;
          return false;
        }
        const activeTarget = selectableProfiles.find((p) => p.profileId === activePatch.profileId);
        const isCross = activePatch.profileId !== liveChat.profileId;
        const updated = await open(
          activePatch.profileId,
          activeReport,
          activePatch.model,
          undefined,
          isCross && activeTarget
            ? { target: activeTarget, checkReady: () => checkRuntimeReady(activeTarget) }
            : undefined,
        );
        lastOk = Boolean(updated);
        if (pendingResolve) {
          pendingResolve(lastOk);
          pendingResolve = undefined;
        }
        const queued = queuedExecution.current;
        if (!queued) break;
        queuedExecution.current = undefined;
        activePatch = queued.patch;
        activeReport = queued.reportError;
        pendingResolve = queued.resolve;
      }
      return lastOk;
    } finally {
      setOptimisticExecution((current) =>
        current?.conversationId === currentChat.conversationId ? null : current,
      );
    }
  }
  const selectionLocked = switching;
  const activeOptimistic =
    optimisticExecution && optimisticExecution.conversationId === chat?.conversationId
      ? optimisticExecution
      : null;
  const pickerProfileId = activeOptimistic?.profileId ?? profileId;
  const pickerKind = activeOptimistic?.kind ?? chat?.kind ?? selectedProfile?.kind ?? '';
  const pickerModel = activeOptimistic
    ? activeOptimistic.model !== undefined
      ? (activeOptimistic.model ?? undefined)
      : activeOptimistic.profileId === chat?.profileId
        ? chat?.model
        : undefined
    : chat?.model;
  const modelAccessibleLabel = goal
    ? t('desktop.chat.selectGoalModel', { title: goal.title })
    : t('desktop.chat.selectAgentModel');
  const composerModel = (
    <div className="composer-model">
      <ModelPicker
        profileId={pickerProfileId}
        kind={pickerKind}
        profiles={selectableProfiles}
        catalogs={directory.catalogs}
        directoryLoading={directory.directoryLoading}
        directoryError={directory.directoryError}
        loadProfiles={directory.loadSelectableProfiles}
        loadCatalog={directory.ensureCatalog}
        favorites={favorites}
        scope={purpose}
        sidechatRuntimeIds={chat?.sidechatRuntimeIds}
        label={modelAccessibleLabel}
        placeholder={modelPlaceholder}
        selected={pickerModel}
        disabled={!chat}
        busy={switchingPermission}
        onSelectExecution={(patch) => void selectExecution(patch)}
        onSettings={onOpenSettings}
      />
    </div>
  );
  const connectionState =
    syncState === 'connected' && !syncError
      ? 'online'
      : syncState === 'connecting' && !syncError
        ? 'connecting'
        : 'offline';
  const startupReady = Boolean(
    chat &&
      (historyKind || avatarReady) &&
      (chat.model || !modelsLoading) &&
      connectionState === 'online',
  );
  const launchContentReady = Boolean(chat || error || runtimeError || syncError);
  useEffect(() => {
    onStartupReadyChange?.(startupReady);
  }, [onStartupReadyChange, startupReady]);
  useEffect(() => {
    onLaunchContentReadyChange?.(launchContentReady);
  }, [onLaunchContentReadyChange, launchContentReady]);
  const connectionLabel = {
    online: t('desktop.chat.online'),
    connecting: t('desktop.chat.connecting'),
    offline: t('desktop.chat.offline'),
  }[connectionState];
  const connectionHint =
    syncError || (syncState === 'reconnecting' ? t('desktop.chat.reconnecting') : connectionLabel);
  const backgroundPause =
    chat?.backgroundPause ??
    (chat?.backgroundPauseReason ? { reason: chat.backgroundPauseReason } : undefined);
  function composerPlaceholder() {
    if (retryTurnId) {
      return stopping ? t('desktop.chat.stopping') : t('desktop.chat.retryingPreparation');
    }
    if (chat?.writerBlocked) return t('desktop.chat.waitForCodex');
    if (chat?.status === 'queued' && !backgroundPause) return t('desktop.chat.waiting');
    if (!active(chat) || ended || currentRun?.endedAt || stopping) return;
    if (chat.userInputRequests?.length || chat.status === 'awaiting_approval') return;
    if (connectionState === 'offline') return t('desktop.chat.waitingForSync');
    if (retrying) return t('desktop.chat.modelRetry');
    if (slowProgress) return t('desktop.chat.noNewProgress');
    if (chat.status === 'starting') return t('desktop.chat.preparing');
  }
  const messageList = useRef<ChatMessagesHandle>(null);
  const [composerActions, setComposerActions] = useState<HTMLDivElement | null>(null);
  const chatSection = useRef<HTMLElement>(null);
  const chatHeader = useRef<HTMLDivElement>(null);
  const chatFooter = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const section = chatSection.current!;
    const header = chatHeader.current!;
    const footer = chatFooter.current!;
    const measure = () => {
      section.style.setProperty('--chat-header-height', header.offsetHeight + 'px');
      section.style.setProperty('--chat-footer-height', footer.offsetHeight + 'px');
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(header, { box: 'border-box' });
    observer.observe(footer, { box: 'border-box' });
    return () => observer.disconnect();
  }, []);

  const [attentionFocus, setAttentionFocus] = useState<{
    target: AttentionNavigation;
    messageId?: string;
  }>();
  useEffect(() => {
    if (!attention || messagesHidden) return;
    let disposed = false;
    const target = attention;
    const locateReply = (view: ChatSnapshot) => {
      const messages =
        view.purpose === 'history' ? sidechatDisplayMessages(view.messages) : view.messages;
      return (
        messages.find((message) => message.id === target.messageId)?.id ??
        (target.runId && (view.purpose === 'history' || !target.messageId)
          ? messages
              .filter(
                (message) =>
                  message.role === 'assistant' &&
                  message.runId === target.runId &&
                  message.text.trim(),
              )
              .at(-1)?.id
          : undefined)
      );
    };
    setError('');
    setRunId('');
    setRun(undefined);
    setRunConversation('');
    void (async () => {
      let view = chatRef.current;
      const loadedReply =
        view?.conversationId === target.conversationId && target.kind === 'result'
          ? locateReply(view)
          : undefined;
      if (!view || !loadedReply) {
        const loaded = historyLimit.current;
        let limit = loaded.conversationId === target.conversationId ? loaded.limit : historyPage;
        view = await client.get(target.conversationId, limit);
        while (!disposed && target.kind === 'result' && !locateReply(view) && view.hasEarlier) {
          limit += historyPage;
          view = await client.get(target.conversationId, limit);
        }
        if (disposed) return;
        historyLimit.current = { conversationId: target.conversationId, limit };
        chatRef.current = view;
        setChat(view);
      }
      if (target.kind === 'failed' || target.kind === 'unknown') {
        if (target.runId) setRunId(target.runId);
        else if (view.status === 'failed' || view.status === 'unknown_outcome')
          onAttentionHandled?.(target);
        else setError(t('desktop.chat.reminderExpired'));
        return;
      }
      const messageId = target.kind === 'result' ? locateReply(view) : undefined;
      if (
        target.kind === 'result'
          ? !messageId
          : !chatApprovals(view).some((item) => item.id === target.approvalId)
      ) {
        setError(
          target.kind === 'approval'
            ? t('desktop.chat.approvalExpired')
            : t('desktop.chat.replyUnavailable'),
        );
        return;
      }
      setAttentionFocus({ target, ...(messageId ? { messageId } : {}) });
    })().catch(() => {
      if (disposed) return;
      setError(t('desktop.chat.reminderUnavailable'));
    });
    return () => {
      disposed = true;
    };
  }, [attention, messagesHidden, onAttentionHandled]);
  useEffect(() => {
    if (messagesHidden || readsPaused || !attentionFocus || attentionFocus.target !== attention)
      return;
    const { target, messageId } = attentionFocus;
    const frame = requestAnimationFrame(() => {
      if (messageId) {
        if (!messageList.current?.focusMessage(messageId)) {
          setError(t('desktop.chat.replyUnavailable'));
          return;
        }
      } else {
        const approval = Array.from(
          chatSection.current?.querySelectorAll<HTMLElement>('[data-chat-approval]') ?? [],
        ).find((node) => node.dataset.chatApproval === target.approvalId);
        if (approval) {
          approval.scrollIntoView({ block: 'nearest' });
          approval.focus({ preventScroll: true });
        } else {
          setError(t('desktop.chat.approvalExpired'));
          return;
        }
      }
      setAttentionFocus(undefined);
      onAttentionHandled?.(target);
    });
    return () => cancelAnimationFrame(frame);
  }, [attention, attentionFocus, messagesHidden, readsPaused, onAttentionHandled]);
  useEffect(() => {
    if (
      !messagesHidden &&
      attention &&
      (attention.kind === 'failed' || attention.kind === 'unknown') &&
      run &&
      run.runId === attention.runId &&
      run.conversationId === attention.conversationId
    )
      onAttentionHandled?.(attention);
  }, [attention, messagesHidden, onAttentionHandled, run]);

  useEffect(() => {
    const native = companionContextBridge();
    if (!native || !reading || !chat?.conversationId) return;
    const send = (conversationId: string | null) => {
      void native
        .postMessage({
          method: 'companionContext',
          deliveryId: companionDeliveryId,
          identity: desktopIdentity(),
          conversationId,
        })
        .catch(() => {});
    };
    const update = () => send(document.visibilityState === 'visible' ? chat.conversationId : null);
    document.addEventListener('visibilitychange', update);
    update();
    return () => {
      document.removeEventListener('visibilitychange', update);
      send(null);
    };
  }, [reading, chat?.conversationId, companionDeliveryId]);
  const showWelcome =
    !openingMessage &&
    !openingItem &&
    !rows.length &&
    chat?.status !== 'queued' &&
    !active(chat) &&
    chat?.status !== 'failed' &&
    chat?.status !== 'unknown_outcome';
  function closeRuns() {
    setRunsOpen(false);
    setQueryTarget(undefined);
    if (embedded && !queryTarget) return;
    requestAnimationFrame(() => {
      if (!queryTarget?.messageId || !messageList.current?.focusMessage(queryTarget.messageId))
        persona.current?.focus();
    });
  }
  useEffect(() => {
    if (!inlineHistory || hidden) return;
    function leaveHistory(event: KeyboardEvent) {
      if (
        event.key !== 'Escape' ||
        event.defaultPrevented ||
        event.isComposing ||
        !chatSection.current?.getClientRects().length ||
        document.querySelector(
          'dialog[open], [role="dialog"], [role="listbox"], [role="menu"], .goal-more[aria-expanded="true"]',
        )
      )
        return;
      event.preventDefault();
      closeRuns();
    }
    document.addEventListener('keydown', leaveHistory);
    return () => document.removeEventListener('keydown', leaveHistory);
  }, [inlineHistory, hidden, queryTarget, setRunsOpen]);
  function discussArchive(text: string) {
    applyIncoming();
    const next = appendText(text);
    setRunsOpen(false);
    setQueryTarget(undefined);
    requestAnimationFrame(() => {
      composerInput.current?.focus();
      composerInput.current?.setSelectionRange(next.length, next.length);
    });
  }
  const personaName = useRef<HTMLElement>(null);
  const [personaNameClipped, setPersonaNameClipped] = useState(false);
  useEffect(() => {
    const name = personaName.current;
    if (!name) return;
    const measure = () => setPersonaNameClipped(name.scrollWidth > name.clientWidth);
    const observer = new ResizeObserver(measure);
    observer.observe(name);
    measure();
    return () => observer.disconnect();
  }, [agentName, historyKind, profileSidebar]);
  const personaControl = (
    <div className={'chat-persona' + (profileSidebar ? ' in-panel' : '')}>
      <button
        ref={persona}
        type="button"
        className="persona"
        aria-label={t('desktop.chat.agentPanelFor', {
          name: String(agentName),
          action: t(runsOpen ? 'desktop.chat.collapse' : 'desktop.chat.view'),
        })}
        aria-describedby={controlPrefix + 'chat-connection-state'}
        aria-expanded={runsOpen}
        aria-controls={controlPrefix + 'execution-history'}
        onClick={(event) => {
          setPetGreeting(performance.now());
          if (runsOpen) closeRuns();
          else {
            setRunsOpen(true);
            if (event.detail === 0)
              requestAnimationFrame(() =>
                document
                  .getElementById(controlPrefix + 'execution-history')
                  ?.querySelector<HTMLElement>('.runs-tabs [aria-selected="true"]')
                  ?.focus({ preventScroll: true }),
              );
          }
        }}
      >
        <span className="persona-avatar">
          <Avatar
            eventKey={chat?.runId}
            action={chatPetAction(chat?.status)}
            greeting={petGreeting}
            onReadyChange={setAvatarReady}
          />
        </span>
        <span className="persona-name">
          <strong ref={personaName}>{agentName}</strong>
          {personaNameClipped && (
            <span className="persona-name-preview" aria-hidden="true">
              {agentName}
            </span>
          )}
        </span>
      </button>
      <span className="visually-hidden" id={controlPrefix + 'chat-connection-state'} role="status">
        {connectionHint}
      </span>
      {connectionState !== 'online' && (
        <div className="persona-connection">
          <div className="persona-connection-card">
            <span>{connectionHint}</span>
            <button className="pill" disabled={refreshing} onClick={() => void refresh()}>
              {refreshing ? (
                <LoadingLabel>{t('desktop.chat.connectingEllipsis')}</LoadingLabel>
              ) : (
                t('desktop.chat.reconnect')
              )}
            </button>
          </div>
        </div>
      )}
    </div>
  );
  const panelTabs = renderArchive
    ? (['runs', 'schedules', 'archive'] as const)
    : (['runs', 'schedules'] as const);
  const selectPanelTab = (tab: (typeof panelTabs)[number]) => {
    if (tab === 'archive') setPreviewSelection(undefined);
    setPanelTab(tab);
  };
  const panelTabLabel = (tab: (typeof panelTabs)[number]) =>
    tab === 'runs'
      ? t('desktop.chat.runHistory')
      : tab === 'schedules'
        ? t('desktop.chat.scheduledTasks')
        : t('desktop.chat.partnerArchive');
  const runScope = allRuns ? 'all' : 'mine';
  const composerDisabled = !chat?.canSend || sessionRefs.preparing || cardInputLocked;
  useEffect(() => {
    if (
      !hidden &&
      !composerDisabled &&
      document.activeElement === document.body &&
      !document.querySelector('dialog[open], [aria-modal="true"]') &&
      chatSection.current?.getClientRects().length
    )
      composerInput.current?.focus();
  }, [hidden, composerDisabled, chat?.conversationId]);
  const runHistory = (
    <Tabs
      className={embedded ? 'goal-run-history' : 'hh-underline-tabs runs-scope-tabs'}
      variant={embedded ? 'primary' : 'secondary'}
      selectedKey={runScope}
      onSelectionChange={(key: string | number) => setAllRuns(key === 'all')}
    >
      <Tabs.ListContainer>
        <Tabs.List aria-label={t('desktop.chat.traceScope')}>
          {(embedded ? ['all', 'mine'] : ['mine', 'all']).map((scope) => (
            <Tabs.Tab key={scope} id={scope}>
              <span className={embedded ? undefined : 'assistant-scope-label'}>
                {t(scope === 'all' ? 'desktop.chat.all' : 'desktop.chat.humanOnly')}
                <Tabs.Indicator />
              </span>
            </Tabs.Tab>
          ))}
        </Tabs.List>
      </Tabs.ListContainer>
      <Tabs.Panel className="runs-list" id={runScope} ref={runHistoryList}>
        {!panelRuns.length && (
          <UiEmptyState
            size="sm"
            media={<Icon name="checklist" />}
            title={t('desktop.chat.emptyHistory')}
            description={t('desktop.chat.emptyHistoryDescription')}
          />
        )}
        {panelRuns.slice(0, displayedRunCount).map((item, i) => {
          const day = dayLabel(item.at);
          const attachments =
            item.conversationId === chat?.conversationId
              ? projections.byRun.get(item.runId)
              : undefined;
          const record = attachments?.[0]?.record;
          const targeted = record && item.runId === queryTarget?.runId;
          const held = 'batchId' in item;
          const selected =
            targeted ||
            (held
              ? heldBatch === item.batchId
              : runId === item.runId &&
                (runConversation || chat?.conversationId) === item.conversationId);
          const status = record
            ? localLabel(record.label)
            : item.summary
              ? t(runStatus[item.summary.status].text)
              : t(held ? 'desktop.activity.held' : 'desktop.activity.handoff');
          const tone =
            record?.tone ?? (item.summary ? runStatus[item.summary.status].tone : 'grey');
          if (inlineHistory && item.summary && !record) {
            return (
              <GoalRunEntry
                key={item.conversationId + item.runId}
                run={item.summary}
                title={item.title}
                source={t(
                  item.source === 'human' ? 'desktop.chat.humanOnly' : activitySources[item.source],
                )}
                status={status}
                tone={tone}
                reply={historyReplies?.get(item.runId)}
                onDetails={() => openRun(item.runId, item.conversationId)}
              />
            );
          }
          return (
            <div key={item.conversationId + item.runId}>
              {(inlineHistory || i === 0 || dayLabel(panelRuns[i - 1]!.at) !== day) && (
                <h3 className="runs-day">{day}</h3>
              )}
              <div
                className="run-history-entry"
                data-last-in-day={!panelRuns[i + 1] || dayLabel(panelRuns[i + 1]!.at) !== day}
              >
                <button
                  ref={targeted ? queryRecord : undefined}
                  type="button"
                  aria-current={selected ? 'true' : undefined}
                  aria-haspopup="dialog"
                  className="run-item"
                  data-ui-tooltip={item.detail ?? item.title}
                  onClick={() =>
                    'batchId' in item && typeof item.batchId === 'string'
                      ? setHeldBatch(item.batchId)
                      : openRun(item.runId, item.conversationId)
                  }
                >
                  {record?.tone ? (
                    <span className={'run-icon ' + tone} aria-hidden="true">
                      <Icon name={record.tone === 'red' ? 'close' : 'clock'} />
                    </span>
                  ) : item.summary ? (
                    <RunStatusIcon status={item.summary.status} />
                  ) : (
                    <span className="run-icon" aria-hidden="true">
                      <Icon name={held ? 'clock' : 'reply'} />
                    </span>
                  )}
                  <span className="run-item-text">
                    <span className="run-item-heading">
                      <strong>{item.title}</strong>
                      <time dateTime={item.at}>{hm(item.at)}</time>
                    </span>
                    <span className="run-item-meta">
                      <span>
                        {Object.hasOwn(activitySources, item.source)
                          ? t(activitySources[item.source])
                          : undefined}
                      </span>
                      <span className={'run-item-status ' + tone}>{status}</span>
                      {!!item.summary?.toolCalls && (
                        <span>
                          {t('desktop.chat.toolCalls', {
                            count: String(item.summary.toolCalls),
                          })}
                        </span>
                      )}
                      {!!item.summary?.failedToolCalls && (
                        <span className="run-item-status red">
                          {t('desktop.activity.failedTools', {
                            count: String(item.summary.failedToolCalls),
                          })}
                        </span>
                      )}
                    </span>
                  </span>
                </button>
                {attachments?.map(({ record, pluginId }) => (
                  <details
                    key={pluginId}
                    className="run-history-related"
                    open={targeted || undefined}
                  >
                    <summary>
                      {t('desktop.activity.linkedRuns', {
                        count: String(record.children.length),
                      })}
                      <Icon name="chevron" />
                    </summary>
                    {record.children.map((child) => (
                      <button
                        className="chat-run-related"
                        key={child.id}
                        type="button"
                        aria-haspopup="dialog"
                        onClick={() => {
                          setDetail({ pluginId, child: child.id });
                          subscription.current?.refresh();
                        }}
                      >
                        <strong>{child.title}</strong>
                        <small>{localLabel(child.status)}</small>
                        <Icon name="chevron" />
                      </button>
                    ))}
                  </details>
                ))}
              </div>
            </div>
          );
        })}
        {displayedRunCount < panelRuns.length && (
          <ScrollLoader onLoad={() => setVisibleRunCount(displayedRunCount + 30)} />
        )}
      </Tabs.Panel>
    </Tabs>
  );
  const profileContent = (
    <Tabs
      className="assistant-panel-tabs"
      variant="primary"
      selectedKey={panelTab}
      onSelectionChange={(key) => {
        const tab = panelTabs.find((item) => item === key);
        if (tab) selectPanelTab(tab);
      }}
    >
      <Tabs.ListContainer className="runs-tabs-container">
        <Tabs.List className="runs-tabs" aria-label={t('desktop.chat.assistantInfo')}>
          {panelTabs.map((tab) => (
            <Tabs.Tab
              key={tab}
              id={tab}
              aria-label={panelTabLabel(tab)}
              data-ui-tooltip={panelTabLabel(tab)}
            >
              <span className="runs-tab-label">{panelTabLabel(tab)}</span>
              <Tabs.Indicator />
            </Tabs.Tab>
          ))}
        </Tabs.List>
      </Tabs.ListContainer>
      <Tabs.Panel key={panelTab} id={panelTab} className="assistant-panel-content">
        {panelTab === 'archive' ? (
          <div className="partner-archive-panel" key={archiveRequest?.id}>
            {renderArchive?.(archiveRequest?.manage ?? false, discussArchive, closeRuns)}
          </div>
        ) : panelTab === 'schedules' ? (
          <SchedulesPanel
            key={goal?.goalId ?? chat?.conversationId}
            goalId={goal?.goalId}
            conversationId={chat?.conversationId}
          />
        ) : (
          runHistory
        )}
      </Tabs.Panel>
    </Tabs>
  );
  const executionDetails = (
    <>
      <OverlayPresence>
        {detail && detailItem && detailState && !hidden && pluginChat && (
          <PluginSurface
            key={detail.pluginId + detail.child + detailItem.plugin!.activationId}
            item={detailItem}
            {...pluginChat}
            chatState={detailState}
            chatActions={{ dismiss: () => setDetail(undefined) }}
          />
        )}
      </OverlayPresence>
      <OverlayPresence>
        {heldBatch && (
          <div className="run-modal-layer">
            <button
              className="run-scrim"
              aria-label={t('desktop.chat.close')}
              onClick={() => setHeldBatch('')}
            />
            <div
              className="run-modal"
              role="dialog"
              aria-modal="true"
              aria-label={t('desktop.chat.unhandledMessages')}
            >
              <header className="run-modal-head">
                <h2>{t('desktop.chat.messageDoesNotNeedAttention')}</h2>
                <div className="run-modal-actions">
                  <IconButton
                    label={t('desktop.chat.close')}
                    icon="close"
                    onClick={() => setHeldBatch('')}
                  />
                </div>
              </header>
              <div className="run-detail held-detail">
                <TriggerEvents batchId={heldBatch} />
              </div>
            </div>
          </div>
        )}
      </OverlayPresence>
      <OverlayPresence>
        {runId && run?.runId === runId && (
          <RunModal
            key={runId}
            run={run}
            hideSidechatSystemText={Boolean(historyKind && !runConversation)}
            title={
              runConversation
                ? t('desktop.chat.goalRunTrace')
                : mergedRuns.has(runId)
                  ? t('desktop.chat.mainRunTrace')
                  : runSummary
                    ? runTitle(runSummary)
                    : t('desktop.chat.runDetails')
            }
            onClose={() => {
              setRunId('');
              setRunConversation('');
              setRun(undefined);
            }}
            onOpen={(id, conversationId) => {
              setRun(undefined);
              openRun(id, conversationId);
            }}
          />
        )}
      </OverlayPresence>
    </>
  );
  return (
    <section
      data-hh-retain={
        initialDraft ||
        composer.contextText ||
        composer.shortcut ||
        composingText ||
        attachments.length ||
        quote ||
        attachmentBusy ||
        switching ||
        profileSidebar ||
        selectedArtifact ||
        sendPending ||
        submittedMessages.length ||
        stopping ||
        pendingInput.current ||
        sessionRefs.preparing ||
        sessionRefs.references.length
          ? 'true'
          : undefined
      }
      ref={chatSection}
      className={
        'chat-view' +
        (historyKind ? ' sidechat' : '') +
        (inlineHistory ? ' with-goal-history' : '') +
        (profileSidebar ? ' with-runs' : '') +
        (selectedArtifact ? ' with-artifact' : '')
      }
      hidden={hidden}
      aria-label={
        goal
          ? goal.title
          : chat?.purpose === 'history'
            ? t('desktop.chat.sideChat')
            : t('desktop.chat.mainChat')
      }
    >
      {inlineHistory && (
        <section
          className="goal-history-panel"
          id={controlPrefix + 'execution-history'}
          aria-label={t('desktop.chat.runHistory')}
        >
          <header>
            <button
              ref={historyBack}
              type="button"
              className="workspace-return"
              onClick={closeRuns}
            >
              <Icon name="back" />
              {t(embedded.backToChat ? 'desktop.goal.backToChat' : 'settings.App.back')}
            </button>
            <h3>{t('desktop.chat.runHistory')}</h3>
          </header>
          {runHistory}
        </section>
      )}
      <div
        className={
          profileSidebar
            ? `runs-panel${renderArchive ? ' archive-capable' : ''}`
            : 'runs-panel-closed'
        }
        id={profileSidebar ? controlPrefix + 'execution-history' : undefined}
        role={profileSidebar ? 'complementary' : undefined}
        aria-label={profileSidebar ? t('desktop.chat.assistantPanel') : undefined}
        onKeyDown={(event) => {
          if (runsOpen && event.key === 'Escape' && !event.defaultPrevented) {
            event.preventDefault();
            closeRuns();
          }
        }}
      >
        {embedded === undefined && (!historyKind || profileSidebar) && personaControl}
        {profileSidebar && (
          <>
            <button
              type="button"
              className="runs-close icon-button"
              aria-label={t('desktop.chat.collapseAssistantPanel')}
              onClick={closeRuns}
            >
              <Icon name="close" />
            </button>
            {profileContent}
          </>
        )}
      </div>
      {runtimeSettingsContainer &&
        createPortal(
          <>
            {renderRuntimeSettings?.({
              currentProfileId: profileId,
              currentModel: chat?.profileId === profileId ? chat.model : undefined,
              pendingProfile: pendingRuntime,
              selectionLocked: selectionLocked || refreshing,
              desktopMain,
              onSelectProfile: (target, checkReady) =>
                void open(target.profileId, reportSettingsError, undefined, undefined, {
                  target,
                  checkReady,
                }),
            })}
            {runtimeError && !selectedProfile?.recovering && (
              <FeedbackToast blocking>{runtimeError}</FeedbackToast>
            )}
          </>,
          runtimeSettingsContainer,
        )}
      {modelSettingsContainer &&
        createPortal(
          <RuntimeConversationModels
            key={chat?.conversationId + ':' + profileId}
            goalTitle={goal ? t('settings.App.goalModelTitle', { title: goal.title }) : undefined}
            kind={selectedProfile?.kind ?? chat?.kind ?? ''}
            onModelsChanged={() => setCatalogRevision((n) => n + 1)}
            label={modelAccessibleLabel}
            value={selectedModelKey}
            options={modelOptions}
            placeholder={modelPlaceholder}
            busy={selectionLocked}
            disabled={!chat || modelsLoading}
            error={runtimeError}
            nextRunNote={
              active(chat) || chat?.status === 'queued'
                ? t('desktop.chat.goalModelAppliesNext')
                : ''
            }
            onSave={async (key) => {
              const model = models.find((item) => modelKey(item) === key);
              return model && model.available !== false
                ? selectExecution({ profileId, model }, reportSettingsError)
                : false;
            }}
          />,
          modelSettingsContainer,
        )}
      {fork.feedback}
      <div className="chat-header-controls" ref={chatHeader}>
        {historyKind && (
          <div className="sidechat-current-heading">
            {(() => {
              const currentSummary = mainSidechatIndex.find(
                (s) => s.conversationId === chat?.conversationId,
              );
              const projectName = currentSummary?.repo;
              return (
                <>
                  {projectName && (
                    <>
                      <span className="sidechat-breadcrumb-project">
                        <span
                          className={`project-monogram tone-${projectTone(projectName)}`}
                          aria-hidden="true"
                        >
                          {projectMonogram(projectName)}
                        </span>
                        <span>{projectName}</span>
                      </span>
                      <span className="sidechat-breadcrumb-sep" aria-hidden="true">
                        /
                      </span>
                    </>
                  )}
                  <span className="sidechat-breadcrumb-title">
                    {sidechatDisplayTitle(chat?.title)}
                  </span>
                </>
              );
            })()}
          </div>
        )}
        {goal &&
          embedded === undefined &&
          (onOpenGoal ? (
            <button
              type="button"
              className="goal-chat-link"
              aria-label={t('desktop.chat.viewNamedGoal', { title: String(goal.title) })}
              aria-describedby={goalState ? goalStatusId : undefined}
              onClick={onOpenGoal}
            >
              <span className="goal-chat-title">{goal.title}</span>
              {goalState && <GoalStatusChip state={goalState} id={goalStatusId} />}
              <Icon name="chevron" />
            </button>
          ) : (
            <p className="connection-hint" role="heading" aria-level={2}>
              {goal.title}
            </p>
          ))}
        {chatError && (
          <FeedbackToast
            {...(typeof error === 'object' && { event: error })}
            tone="danger"
            blocking={!error && Boolean(runtimeError)}
            action={
              !chat
                ? {
                    children: t('desktop.chat.openRuntimeSettings'),
                    onPress: () => onOpenSettings('runtime'),
                  }
                : undefined
            }
          >
            {chatError}
          </FeedbackToast>
        )}
      </div>
      <ChatMessages
        panelOpen={profileSidebar || Boolean(selectedArtifact)}
        conversationId={chat?.conversationId}
        initialUnreadId={initialUnreadId}
        turns={turns}
        lastMessageText={rows.at(-1)?.message.text}
        ref={messageList}
        composerActions={composerActions}
        hasEarlier={!!chat?.hasEarlier}
        petOverlapComposer={desktopMain && !hidden && !attention ? chatFooter : null}
        onReachTop={() => {
          if (!chat) return;
          const loaded = historyLimit.current;
          historyLimit.current = {
            conversationId: chat.conversationId,
            limit:
              (loaded.conversationId === chat.conversationId ? loaded.limit : historyPage) +
              historyPage,
          };
          subscription.current?.refresh();
        }}
      >
        {openingMessage}
        {showWelcome && !runsOpen && (
          <div className="message-group assistant chat-greeting">
            <div className="bubble assistant">
              <p>{t('chat.greeting', { agent: agentName })}</p>
              <p>{goal ? t('desktop.chat.goalComposePlaceholder') : t('chat.welcomeHint')}</p>
            </div>
          </div>
        )}
        {rows.map(({ message, showSource, goalReply }) => {
          const submitted = submittedForChat.find(
            (item) => item.clientMessageId === message.clientMessageId,
          );
          const isLocal = Boolean(submitted && !persistedMessageIds.has(message.id));
          // The command can sync to chat before the plugin operation finishes.
          const status = submitted?.status;
          const sendingStatus =
            typeof status === 'object' ? (
              'pluginProgress' in status ? (
                <LoadingLabel>{t(status.pluginProgress)}</LoadingLabel>
              ) : (
                t(status.pluginError)
              )
            ) : isLocal && status ? (
              t(status)
            ) : undefined;
          const quoteEnabled =
            Boolean(chat && canQuoteMessage(message, chat)) &&
            !isLocal &&
            !message.cardResponse &&
            !message.userInputRequest;
          if (message.card && chat) {
            const Card =
              message.card.payload.templateId === questionnaireTemplateId
                ? QuestionnaireCard
                : GenericFormCard;
            return (
              <div key={message.id} className="message-group assistant">
                <Card
                  card={message.card}
                  submit={(reply) => client.submitCard(chat.conversationId, reply)}
                  refresh={() => subscription.current?.refresh()}
                />
              </div>
            );
          }
          const run = sidechatRunRows.get(message);
          const feed =
            message === pendingMessage ? (
              <PendingSidechatRun startedAt={message.createdAt} />
            ) : (
              run && (
                <ManagedSidechatRunSummary
                  key={run.runId}
                  run={run}
                  events={chat?.events}
                  replies={replies.get(run.runId)}
                  waiting={run === currentRun ? composerPlaceholder() : undefined}
                  conversationId={chat!.conversationId}
                  loadRun={client.run}
                />
              )
            );
          return message.origin === 'event' ? (
            <div
              key={message.id}
              className="runtime-progress"
              role="note"
              style={{ justifyContent: 'center' }}
            >
              <span>{t(triggerTitles.event)}</span>
            </div>
          ) : (
            <div
              key={message.clientMessageId ? 'submitted:' + message.clientMessageId : message.id}
              className={'message-group ' + message.role}
              data-chat-turn={turnIds.has(message.id) ? message.id : undefined}
              ref={message.role === 'assistant' ? readMessage : undefined}
              data-chat-message={message.id}
              tabIndex={-1}
            >
              {showSource &&
                message.source &&
                !projections.hideSources.has(message.source.runId) && (
                  <button
                    className="message-source"
                    onClick={() => openRun(message.source!.runId, message.source!.conversationId)}
                  >
                    {goalReply ? t('desktop.chat.fromGoalTrace') : sourceLabel(message.source)} ·{' '}
                    {hm(message.createdAt)}
                  </button>
                )}
              {message.role === 'assistant' && feed}
              {message.source?.kind !== 'goal' && (
                <div className={'bubble ' + message.role}>
                  {historyKind && message.role === 'assistant' && sidechatAvatar}
                  <QuotableMessage
                    conversationId={conversationId}
                    message={message}
                    agentName={agentName}
                    enabled={quoteEnabled}
                    extraAction={
                      message.canFork &&
                      selectedProfile?.availability !== 'unavailable' &&
                      selectedProfile?.capabilities?.actions?.forkConversation?.available !==
                        false &&
                      onOpenSidechat &&
                      chat && (
                        <button
                          type="button"
                          className="quote-icon-button"
                          disabled={fork.busy}
                          aria-label={t('desktop.chat.fork')}
                          aria-description={t('desktop.chat.forkDescription')}
                          onClick={() => void fork.create(chat.conversationId, message.id)}
                        >
                          <ForkIcon />
                          <UiTooltip className="hh-inline-tooltip" aria-hidden="true">
                            {t('desktop.chat.fork')}
                          </UiTooltip>
                        </button>
                      )
                    }
                    footer={
                      message.role === 'assistant' ? (
                        <>
                          {purpose === 'main' && message.recalledMemories?.length ? (
                            <RecalledMemories
                              memories={message.recalledMemories}
                              replyCreatedAt={message.createdAt}
                            />
                          ) : null}
                          {purpose === 'main' &&
                          onOpenSidechatById &&
                          mainSidechatIndex.length > 0 ? (
                            <SidechatDrilldownLinks
                              text={message.text}
                              sidechats={mainSidechatIndex}
                              onOpen={onOpenSidechatById}
                            />
                          ) : null}
                          {queryHints(message.id)}
                        </>
                      ) : undefined
                    }
                    onQuote={quoteMessage}
                    onAddFile={chat?.canSend && !attachmentBusy ? addFileFromMessage : undefined}
                    onJump={(id) => void jumpToQuotedMessage(id)}
                  >
                    {message.role === 'assistant' ? (
                      <MessageMarkdown
                        key={desktopLanguage()}
                        text={message.text}
                        conversationId={conversationId}
                        imageSource={
                          chat && message.inlineFileImages?.length
                            ? {
                                conversationId: chat.conversationId,
                                messageId: message.id,
                                images: message.inlineFileImages,
                              }
                            : undefined
                        }
                        assistantMessage
                        messageId={message.id}
                        onPreview={openArtifact}
                      />
                    ) : message.cardResponse ? (
                      <UserMessageText
                        text={t(
                          message.cardResponse.action === 'skip'
                            ? 'desktop.chat.cardSkipped'
                            : 'desktop.chat.cardSubmitted',
                        )}
                      />
                    ) : (
                      <UserMessage
                        message={message}
                        sources={sessionRefs.sources}
                        onPreview={sessionRefs.preview}
                      />
                    )}
                    {message.extension &&
                      pluginChat &&
                      chat &&
                      slots.messages
                        .filter((item) => item.plugin!.pluginId === message.extension!.pluginId)
                        .map((item) => (
                          <PluginSurface
                            key={item.id + item.plugin!.activationId}
                            {...pluginChat}
                            item={item}
                            chatState={{
                              conversationId: chat.conversationId,
                              data: message.extension!.data,
                              disabled: actionDisabled,
                            }}
                            chatActions={{ submit: submitShortcut }}
                          />
                        ))}
                  </QuotableMessage>
                </div>
              )}
              {message.forkedFromConversationId && onOpenSidechat && (
                <button
                  type="button"
                  className="sidechat-fork-origin"
                  data-ui-tooltip={t('desktop.chat.openParent')}
                  disabled={fork.busy}
                  onClick={() => void fork.openParent(message.forkedFromConversationId!)}
                >
                  <ForkIcon />
                  {t('desktop.chat.forkOrigin')}
                </button>
              )}
              {message.role === 'user' && queryHints(message.id)}
              {message.userInputReply && (
                <span className="steering-status" role="status">
                  {message.userInputReply.receipt.status === 'accepted'
                    ? t('desktop.chat.answered')
                    : t('desktop.chat.answerUnconfirmed')}
                </span>
              )}
              {message.preparationTimedOut && (
                <span className="steering-status danger" role="status">
                  {t('desktop.chat.preparationTimedOut')}
                </span>
              )}
              {(sendingStatus || message.steering) && (
                <span className="steering-status" role="status">
                  {sendingStatus ?? steeringStatus(message.steering!)}
                </span>
              )}
              {conversationId && artifactRows.has(message.id) && (
                <ArtifactCards
                  conversationId={conversationId}
                  artifacts={artifactRows.get(message.id)!}
                  onOpen={openArtifact}
                  onQuote={
                    quoteEnabled
                      ? () => quoteMessage({ mode: 'message', messageId: message.id })
                      : undefined
                  }
                  onAddFile={chat?.canSend && !attachmentBusy ? addFileFromMessage : undefined}
                />
              )}
              {message.role === 'user' && feed}
            </div>
          );
        })}
        {purpose === 'main' && waitingForFirstReply && replyDots}
        {waitingInSidechat && (
          <div className="message-group assistant">
            <div className="bubble assistant sidechat-waiting">
              {sidechatAvatar}
              {replyDots}
            </div>
          </div>
        )}
        {openingItem && openingKey && pluginChat && chat && (
          <PluginSurface
            key={openingKey + openingItem.plugin!.activationId + chat.conversationId}
            item={openingItem}
            {...pluginChat}
            beforeSubmit={beforeSubmit}
            chatState={{
              conversationId: chat.conversationId,
              data: chat.messages
                .filter((m) => m.extension?.pluginId === openingItem.plugin!.pluginId)
                .map((m) => m.extension!.data),
              disabled: false,
            }}
            chatActions={{
              dismiss: () => {
                localStorage.setItem(openingKey, 'dismissed');
                setOpeningDone(openingKey);
              },
            }}
          />
        )}

        {chat?.status === 'cancelled' && (
          <div className="execution-stopped" role="status">
            {t('desktop.chat.stopped')}
          </div>
        )}
        {chat?.historySummaryOnly && (
          <div className="runtime-progress" role="status">
            <span>{t('desktop.chat.historySummaryOnlyNotice')}</span>
          </div>
        )}
        {backgroundPause && <BackgroundBudgetNotice pause={backgroundPause} />}
        {chat?.writerBlocked && (
          <div className="runtime-progress" role="status" id={writerStatusId}>
            <strong>{t('desktop.chat.codexInputLocked')}</strong>
          </div>
        )}
        {chat &&
          (chat.status === 'failed' || chat.status === 'unknown_outcome') &&
          !rows.some(
            ({ message }) => message.id === chat.turnMessageId && message.preparationTimedOut,
          ) &&
          !(chat.writerBlocked && chat.failureReason === 'runtime_session_busy') && (
            <div className="runtime-progress" role="status">
              <strong>
                {chat.failureReason
                  ? Object.hasOwn(failureMessages, chat.failureReason)
                    ? t(failureMessages[chat.failureReason])
                    : undefined
                  : chat.status === 'failed'
                    ? t('desktop.chat.runFailedHint')
                    : t('desktop.chat.incompleteOutcome')}
              </strong>
              {!hasCurrentFeed && toolNotice && <span>{toolNotice}</span>}
              {!hasCurrentFeed && chat.runId && (
                <button className="pill" onClick={() => openRun(chat.runId!)}>
                  {t('desktop.chat.viewRunDetails')}
                </button>
              )}
            </div>
          )}
        {purpose !== 'main' && failedTools > 0 && chat?.runId && chat.status !== 'failed' && (
          <div className="runtime-progress" role="status">
            <span>{t('desktop.chat.toolCallFailuresSummary', { count: failedTools })}</span>
            <button className="pill" onClick={() => openRun(chat.runId!)}>
              {t('desktop.chat.viewRunDetails')}
            </button>
          </div>
        )}
        <div hidden={runsOpen}>{recommendations}</div>
      </ChatMessages>
      <div className="composer-area composer-dock" ref={chatFooter}>
        {pendingApprovals.map((pending) => {
          const computerUseDetails =
            pending.kind === 'tool' ? computerUseApprovalDetails(pending.details) : undefined;
          const computerUseApp = computerUseDetails?.appName;
          return (
            <div
              className={
                pending.kind === 'resource'
                  ? 'runtime-approval resource-approval'
                  : 'runtime-approval'
              }
              key={pending.id}
              data-chat-approval={pending.id}
              tabIndex={-1}
            >
              <strong>
                {pending.kind === 'resource' && <Icon name="shield-alert" />}
                {computerUseApp
                  ? t('desktop.chat.allowCodexApp', { app: String(computerUseApp) })
                  : {
                      command: t('desktop.chat.allowCommand'),
                      'file-change': t('desktop.chat.allowEditing'),
                      tool: t('desktop.chat.allowOperation'),
                      resource: t('desktop.chat.authorizationRequired'),
                    }[pending.kind]}
              </strong>
              {computerUseApp ? (
                <p>
                  {t('desktop.chat.oncePermissionHint')}
                  {computerUseDetails?.persistable && t('desktop.chat.alwaysPermissionHint')}
                </p>
              ) : (
                <ApprovalDetails kind={pending.kind} details={pending.details} />
              )}
              {pending.kind !== 'resource' && (
                <p>
                  {pending.continuation === 'native-followup'
                    ? t('desktop.chat.continueAfterApproval')
                    : t('desktop.chat.waitingForDecision')}
                </p>
              )}
              <button
                className="pill"
                disabled={approvalBusy}
                onClick={() => void decide(pending.id, 'deny')}
              >
                {t('desktop.chat.deny')}
              </button>
              <button
                className={computerUseApp ? 'pill' : 'pill primary'}
                disabled={approvalBusy}
                onClick={() => void decide(pending.id, 'allow')}
              >
                {computerUseApp
                  ? t('desktop.chat.allowOnce')
                  : pending.kind === 'resource'
                    ? t('desktop.chat.allowContinue')
                    : t('desktop.chat.approveOnce')}
              </button>
              {computerUseDetails?.persistable && (
                <button
                  className="pill primary"
                  disabled={approvalBusy}
                  onClick={() => void decide(pending.id, 'allow-always')}
                >
                  {t('desktop.chat.allowThisApp')}
                </button>
              )}
              {(pending.kind === 'command' || pending.kind === 'file-change') && (
                <button
                  className="pill primary"
                  disabled={approvalBusy}
                  onClick={() => void decide(pending.id, 'allow-always')}
                >
                  {t('desktop.chat.allowThisSession')}
                </button>
              )}
            </div>
          );
        })}
        {chat?.userInputRequests?.slice(0, 1).map((request) => (
          <UserQuestionFlow
            key={`${chat.conversationId}:${request.runId}:${request.id}`}
            conversationId={chat.conversationId}
            request={request}
            refresh={() => subscription.current?.refresh()}
          />
        ))}
        {composerAccessory}
        <div className="chat-composer-actions" ref={setComposerActions} />
        {runtimeFailure === missingAssistant && !editingRuntime && !error && !hidden && (
          <NoAssistantToast
            key={unavailableKey}
            storageKey={unavailableKey}
            openSettings={() => onOpenSettings('runtime')}
          />
        )}
        <div className="composer-row">
          {sessionRefs.panel}
          <form
            className="composer"
            onMouseDown={(event) => {
              if (
                !composerDisabled &&
                event.button === 0 &&
                event.target instanceof HTMLElement &&
                event.target.matches(
                  '.composer, .composer-input-row, .composer-settings, .composer-primary-actions, .composer-execution',
                )
              ) {
                event.preventDefault();
                composerInput.current?.focus();
              }
            }}
            onDragOver={(event) => {
              event.preventDefault();
              event.dataTransfer.dropEffect = attachmentBusy || !chat?.canSend ? 'none' : 'copy';
            }}
            onDrop={(event) => {
              event.preventDefault();
              if (
                Array.from(event.dataTransfer.items).some(
                  (item) => item.webkitGetAsEntry()?.isDirectory,
                )
              ) {
                setError(t('desktop.chat.foldersUnsupported'));
                return;
              }
              void pasteFiles(Array.from(event.dataTransfer.files));
            }}
            onSubmit={(e) => {
              e.preventDefault();
              composerInput.current?.focus();
              void send();
            }}
          >
            <AttachmentDrafts
              attachments={attachments}
              attachmentBusy={attachmentBusy}
              onRemove={(path) =>
                setAttachments((items) => items.filter((item) => item.path !== path))
              }
            />
            {quote && (
              <QuoteBlock
                quote={quote.preview}
                onJump={(id) => void jumpToQuotedMessage(id, 'smooth')}
                agentName={agentName}
                onRemove={removeQuote}
              />
            )}
            <div className="composer-input-row">
              <ReferenceComposer
                ref={composerInput}
                agentName={agentName}
                references={sessionRefs.references}
                onPreview={sessionRefs.preview}
                {...sessionRefs.inputProps}
                aria-describedby={chat?.writerBlocked ? writerStatusId : undefined}
                placeholder={
                  composerPlaceholder() ??
                  (embedded ? t('desktop.goal.chatPrompt', { name: agentName }) : undefined)
                }
                onPaste={(event) => {
                  const files = Array.from(event.clipboardData.files);
                  if (!files.length) {
                    sessionRefs.paste(event);
                    return;
                  }
                  event.preventDefault();
                  const text = event.clipboardData.getData('text/plain');
                  if (text) {
                    const start = composerInput.current?.selectionStart ?? draft.length;
                    const end = composerInput.current?.selectionEnd ?? start;
                    const next = draft.slice(0, start) + text + draft.slice(end);
                    pendingInput.current = undefined;
                    setDraft(next);
                    sessionRefs.changed(next, start + text.length);
                  }
                  void pasteFiles(files, true);
                }}
                value={draft}
                disabled={composerDisabled || speechActive}
                isComposing={composingText}
                onCompositionChange={(active) => {
                  setComposingText(active);
                  if (active) invalidatePendingSubmit();
                }}
                onChange={(value, caret) => {
                  setDraft(value);
                  sessionRefs.changed(value, caret);
                }}
                onKeyDown={(e) => {
                  if (sessionRefs.keyDown(e)) return;
                  if (quote && draft === '' && (e.key === 'Backspace' || e.key === 'Delete')) {
                    e.preventDefault();
                    removeQuote();
                    return;
                  }
                  if (e.key === 'Enter' && !e.metaKey && !e.shiftKey && !e.altKey && !e.ctrlKey) {
                    e.preventDefault();
                    void send();
                  }
                }}
              />
            </div>
            <div className="composer-settings" aria-busy={switching}>
              <button
                type="button"
                className="icon-button composer-add"
                aria-label={t('desktop.chat.addContext')}
                aria-expanded={sessionRefs.inputProps['aria-expanded']}
                aria-controls={sessionRefs.inputProps['aria-controls']}
                disabled={
                  attachmentBusy || !chat?.canSend || cardInputLocked || sessionRefs.preparing
                }
                onMouseDown={(event) => event.preventDefault()}
                onClick={sessionRefs.openPicker}
              >
                <Icon name="plus" />
              </button>
              {chat &&
                (['codex', 'pi', 'claude-code', 'antigravity', 'gemini'].includes(chat.kind) ||
                  (chat.kind === 'opencode' && !!chat.permission)) && (
                  <PermissionMenu
                    label={t('desktop.chat.permission', {
                      mode: String(
                        chat.permission
                          ? t(permissions[chat.permission].name)
                          : historyKind === 'codex'
                            ? t('desktop.chat.codexNativePermission')
                            : t('desktop.chat.runtimeConfiguration'),
                      ),
                    })}
                    icon={chat.permission ? permissions[chat.permission].icon : 'shield'}
                    danger={chat.permission === 'full'}
                    busy={switchingPermission}
                    disabled={selectionLocked}
                    onOpen={() => setFullConfirm(false)}
                  >
                    {(close) =>
                      (chat.kind === 'pi' || chat.kind === 'opencode'
                        ? (['ask', 'full'] as const)
                        : (['ask', 'auto', 'full'] as const)
                      ).map((level) => (
                        <button
                          type="button"
                          key={level}
                          role="menuitemradio"
                          aria-checked={chat.permission === level}
                          className={level === 'full' ? 'danger' : ''}
                          onClick={() => {
                            if (level === chat.permission) return close();
                            if (level === 'full' && !fullConfirm) return setFullConfirm(true);
                            close();
                            void open(profileId, setError, undefined, level);
                          }}
                        >
                          <Icon name={permissions[level].icon} />
                          <strong>
                            {level === 'full' && fullConfirm
                              ? t('desktop.chat.confirmEnable')
                              : t(permissions[level].name)}
                          </strong>
                          <span>
                            {level === 'full' && fullConfirm
                              ? t(
                                  chat.kind === 'antigravity'
                                    ? 'desktop.chat.antigravityFullConfirmHint'
                                    : 'desktop.chat.fullAccessEnabledHint',
                                )
                              : level === 'ask' && chat.kind === 'pi'
                                ? t('desktop.chat.askForCommandsAndEdits')
                                : t(permissions[level].hint)}
                          </span>
                        </button>
                      ))
                    }
                  </PermissionMenu>
                )}
              <div className="composer-primary-actions">
                {!goal && (
                  <div
                    className="composer-execution"
                    role="group"
                    aria-label={t('desktop.chat.model')}
                  >
                    {composerModel}
                  </div>
                )}
                {goal && composerModel}
                <SpeechInput
                  key={draftKey}
                  disabled={composerDisabled || attachmentBusy || switching}
                  hidden={Boolean(hidden)}
                  getDraft={() => readDraft().text}
                  onText={setDraft}
                  onActive={setSpeechActive}
                  onSend={(text) => void send(text)}
                />
                {!canStop || hasVisibleDraft(composer) ? (
                  <button
                    type="submit"
                    className="send icon-button"
                    aria-label={t('desktop.chat.send')}
                    data-ui-tooltip={
                      canUseModel || packageDraft
                        ? t('desktop.chat.sendEnter')
                        : t('desktop.chat.selectModelFirst')
                    }
                    disabled={
                      !chat ||
                      stopping ||
                      (!canUseModel && !packageDraft) ||
                      cardInputLocked ||
                      sendPending ||
                      switching ||
                      chat.status === 'starting' ||
                      !chat.canSend ||
                      sessionRefs.preparing ||
                      attachmentBusy ||
                      (!draft.trim() &&
                        !attachments.length &&
                        (Boolean(quote) || !sessionRefs.references.length))
                    }
                  >
                    <Icon name="arrow" />
                  </button>
                ) : (
                  <button
                    type="button"
                    className="stop-execution icon-button"
                    aria-label={
                      stopping ? t('desktop.chat.runStopping') : t('desktop.chat.stopRun')
                    }
                    data-ui-tooltip={
                      stopping ? t('desktop.chat.stopping') : t('desktop.chat.stopRun')
                    }
                    disabled={stopping}
                    onClick={() => void stopExecution()}
                  >
                    <Icon name="stop" />
                  </button>
                )}
              </div>
            </div>
          </form>
        </div>
      </div>
      {selectedArtifact && chat && (
        <aside
          className="chat-artifact-panel"
          aria-label={t('desktop.chat.artifactPreview')}
          onKeyDown={(event) => {
            if (event.key === 'Escape' && !event.defaultPrevented) {
              event.preventDefault();
              closeArtifact();
            }
          }}
        >
          <header className="chat-artifact-header">
            <Icon name={'webUrl' in selectedArtifact ? 'globe' : 'file'} />
            <strong data-ui-tooltip={selectedArtifact.title}>{selectedArtifact.title}</strong>
            <button
              ref={artifactClose}
              type="button"
              className="icon-button"
              aria-label={t('desktop.chat.closeArtifactPreview')}
              onClick={closeArtifact}
            >
              <Icon name="close" />
            </button>
          </header>
          <ArtifactPreviewPanel
            key={chat.conversationId + ':' + chatPreviewKey(selectedArtifact)}
            conversationId={chat.conversationId}
            artifact={selectedArtifact}
          />
        </aside>
      )}
      <OverlayPresence>
        {profilePopup && !hidden && (
          <Drawer
            title={t('desktop.chat.assistantPanel')}
            className="profile-popup"
            onClose={closeRuns}
          >
            <div id={controlPrefix + 'execution-history'} className="profile-popup-body">
              <div className="profile-popup-persona">
                <Avatar
                  eventKey={chat?.runId}
                  action={chatPetAction(chat?.status)}
                  greeting={petGreeting}
                />
                <strong>{agentName}</strong>
              </div>
              {profileContent}
            </div>
            {executionDetails}
          </Drawer>
        )}
      </OverlayPresence>
      {!profilePopup && executionDetails}
    </section>
  );
}
