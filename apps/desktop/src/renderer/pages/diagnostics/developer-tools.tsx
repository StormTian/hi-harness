import { FeedbackToast } from '../../ui/result-toast.js';
import { Tabs } from '@heroui/react/tabs';
import { IconButton } from '../../ui/components.js';
import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type {
  ConversationRun,
  ModelUsageCall,
  ModelUsageOperation,
  ModelUsageReport,
  ModelUsageStage,
  ModelUsageScenario,
  ModelUsageTotals,
  ModelTokenUsage,
  PromptCapture,
  PromptCaptureSettings,
} from '@hi-harness/contracts';
import { sumUsageTotals } from '@hi-harness/model-usage/totals';
import { client } from '../../host/chat-client.js';
import { accountRequest, desktopIdentity, rememberIdentity } from '../../host/account-client.js';
import { desktopLanguage, t } from '../../i18n/locale.js';
import { dateText, moveDate } from '../models/model-usage.js';
import { RuntimeTracePanel } from './runtime-trace.js';
import { ModelReceiptBody, PromptPreview } from './prompt-preview.js';
import { UiSwitch } from '../../ui/ui-switch.js';
import { UiSelect } from '../../ui/ui-select.js';
import './developer-tools.css';

const n = (value: number | null | undefined) =>
  value == null ? '—' : value.toLocaleString(desktopLanguage());
const scenarioLabel = (scenario: ModelUsageScenario) =>
  ({
    main_chat: t('settings.modelUsage.mainChat'),
    side_chat: t('settings.modelUsage.sideChat'),
    goal_chat: t('settings.modelUsage.goalSession'),
    event_decision: t('settings.modelUsage.eventDecision'),
    memory_generation: t('settings.modelUsage.memoryGeneration'),
    memory_graph: t('desktop.developerTools.memoryGraph'),
  })[scenario];
const stageLabel = (stage: ModelUsageStage) => {
  if (stage === 'subagent') return t('desktop.developerTools.subagent');
  if (stage === 'memory_recall') return t('desktop.developerTools.memoryRerank');
  if (stage === 'memory_embedding') return t('desktop.developerTools.remoteEmbeddings');
  return scenarioLabel(stage);
};
const sourceLabel = (source: PromptCapture['source']) =>
  ({
    provider_request: t('desktop.developerTools.outboundModelRequest'),
    provider_response: t('desktop.developerTools.modelReceipt'),
    model_request: t('desktop.developerTools.modelRequestFromHHPromptFields'),
    hh_input: t('desktop.developerTools.hhDispatchInput'),
    hh_steer: t('desktop.developerTools.followUpSubmittedByHHToHarness'),
  })[source];
const sectionLabel = (name: string) =>
  (
    Object.assign(Object.create(null), {
      instruction: t('desktop.developerTools.otherSubmittedInstruction'),
      memoryRecall: t('desktop.developerTools.recalledMemory'),
      response_format: t('desktop.developerTools.responseFormatAndDecisionQuestions'),
      configuredSystem: t('desktop.developerTools.hhSystemInstruction'),
      configuredToolNames: t('desktop.developerTools.hhToolNames'),
      messages: t('desktop.developerTools.messages'),
      system: t('desktop.developerTools.systemInstruction'),
      instructions: t('desktop.developerTools.systemInstruction'),
      tools: t('desktop.developerTools.toolDefinitions'),
      input: t('desktop.developerTools.input'),
      contents: t('desktop.developerTools.contents'),
      state: t('desktop.developerTools.decisionContext'),
      questions: t('desktop.developerTools.decisionQuestions'),
    }) as Record<string, string>
  )[name] ?? name;

async function savePrompt(prompt: PromptCapture) {
  const native = window.webkit?.messageHandlers?.hh;
  if (native) {
    const saved = (await native.postMessage({
      method: 'exportCapturedPrompt',
      identity: desktopIdentity(),
      id: prompt.id,
    })) as { cancelled: boolean };
    return !saved.cancelled;
  }
  const url = URL.createObjectURL(
    new Blob([JSON.stringify(prompt, null, 2)], { type: 'application/json' }),
  );
  const link = document.createElement('a');
  link.href = url;
  link.download = 'HH-prompt-' + prompt.id + '.json';
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
  return true;
}

type ObservedRequest = { id: string; capturedAt: string; call?: ModelUsageCall };

function retainedRequests(operation: ModelUsageOperation): ObservedRequest[] {
  const requests = new Map<string, ObservedRequest>();
  for (const capture of operation.prompts)
    if (capture.source === 'provider_request')
      requests.set(capture.id, { id: capture.id, capturedAt: capture.capturedAt });
  for (const call of operation.calls ?? [])
    requests.set(call.id, { id: call.id, capturedAt: call.capturedAt, call });
  return [...requests.values()].sort((a, b) => a.capturedAt.localeCompare(b.capturedAt));
}

const totalFor = (usage: ModelTokenUsage | null | undefined) =>
  usage ? usage.inputTokens + usage.outputTokens : null;

function requestLabel(index: number) {
  return t('desktop.developerTools.requestNumber', { number: index + 1 });
}

function observationTime(value: string, precise = false) {
  const date = new Date(value);
  return precise
    ? date.toLocaleTimeString(desktopLanguage(), {
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
        fractionalSecondDigits: 3,
        hour12: false,
      })
    : date.toLocaleTimeString(desktopLanguage(), { hour12: false });
}

async function openObservedConversation(conversationId: string) {
  const identity = desktopIdentity();
  const native = window.webkit?.messageHandlers?.hh;
  if (native) {
    await native.postMessage({ method: 'openObservedConversation', identity, conversationId });
  } else {
    window.dispatchEvent(
      new CustomEvent('hh-open-attention', {
        detail: { identity, conversationId, observedConversation: true },
      }),
    );
  }
}

function PromptInspector({
  operation,
  request,
  captureEnabled,
}: {
  operation: ModelUsageOperation;
  request: ObservedRequest | undefined;
  captureEnabled: boolean | undefined;
}) {
  const [prompt, setPrompt] = useState<PromptCapture>();
  const input = operation.prompts.find((item) => item.id === request?.id);
  const response = request?.call?.response;
  const inScope = operation.prompts.filter(
    (item) => item.source !== 'provider_request' || item.id === input?.id,
  );
  if (response) inScope.push(response);
  const [selected, setSelected] = useState(
    () =>
      input?.id ??
      response?.id ??
      inScope.find((capture) => capture.source === 'model_request')?.id ??
      inScope[0]?.id ??
      '',
  );
  const capture = inScope.find((value) => value.id === selected);
  const [status, setStatus] = useState<{ message: string; tone: 'default' | 'danger' }>();
  const [saving, setSaving] = useState(false);
  useEffect(() => {
    if (!selected) return;
    let live = true;
    client.capturedPrompt(selected).then(
      (value) => {
        if (live) setPrompt(value);
      },
      () => {
        if (live)
          setStatus({
            message: t('desktop.developerTools.captureExpiredOrUnavailable'),
            tone: 'danger',
          });
      },
    );
    return () => {
      live = false;
    };
  }, [selected]);
  async function exportPrompt() {
    if (!prompt) return;
    setSaving(true);
    setStatus(undefined);
    try {
      if (await savePrompt(prompt))
        setStatus({ message: t('desktop.developerTools.exportedLocally'), tone: 'default' });
    } catch {
      setStatus({ message: t('desktop.developerTools.exportFailed'), tone: 'danger' });
    } finally {
      setSaving(false);
    }
  }
  return (
    <section className="developer-prompt" aria-label="Prompt">
      <div className="developer-prompt-head">
        <div>
          <h3>
            {capture?.source === 'provider_response'
              ? t('desktop.developerTools.modelReceipt')
              : 'Prompt'}
          </h3>
          {capture && <p>{sourceLabel(capture.source)}</p>}
        </div>
        {capture && (
          <button disabled={!prompt || saving} onClick={() => void exportPrompt()}>
            {t('desktop.developerTools.exportJSON')}
          </button>
        )}
      </div>
      {inScope.length > 1 && (
        <div
          className="developer-source-options"
          role="group"
          aria-label={t('desktop.developerTools.captureScope')}
        >
          {inScope.map((item) => (
            <button
              key={item.id}
              type="button"
              aria-pressed={item.id === selected}
              onClick={() => {
                if (item.id === selected) return;
                setPrompt(undefined);
                setStatus(undefined);
                setSelected(item.id);
              }}
            >
              {sourceLabel(item.source)}
              {' · '}
              {observationTime(item.capturedAt, item.source === 'provider_request')}
            </button>
          ))}
        </div>
      )}
      {request && !input && (
        <p className="developer-note">{t('desktop.developerTools.requestPromptUnavailable')}</p>
      )}
      {request && !response && (
        <p className="developer-note">{t('desktop.developerTools.requestReceiptUnavailable')}</p>
      )}
      {!capture && !request && (
        <p className="developer-note">
          {t(
            captureEnabled === false
              ? 'desktop.developerTools.captureDisabledForNewRequests'
              : 'desktop.developerTools.thereIsNoRetainedPromptForThis',
          )}
        </p>
      )}
      {prompt?.source === 'provider_response' && <ModelReceiptBody prompt={prompt} />}
      {prompt && prompt.source !== 'provider_response' && (
        <>
          <PromptPreview key={prompt.id} prompt={prompt} sectionLabel={sectionLabel} />
          <p className="developer-note">
            {t(
              prompt.source === 'provider_request'
                ? 'desktop.developerTools.outboundRequestScope'
                : prompt.source === 'model_request'
                  ? 'desktop.developerTools.sizesAreUTF8BytesOfThe'
                  : 'desktop.developerTools.includesHHInputAndVisibleSettingsThe',
            )}
          </p>
        </>
      )}
      {capture && !prompt && !status && (
        <p className="developer-note" role="status">
          {t('desktop.developerTools.readingCapture')}
        </p>
      )}
      {status && <FeedbackToast tone={status.tone}>{status.message}</FeedbackToast>}
    </section>
  );
}

function UsageNumbers({
  usage,
  totals,
}: {
  usage?: ModelTokenUsage | null;
  totals?: ModelUsageTotals;
}) {
  return (
    <div className="developer-summary">
      <span>
        {t('desktop.developerTools.input')} <b>{n(totals?.inputTokens ?? usage?.inputTokens)}</b>
      </span>
      <span>
        {t('desktop.developerTools.cacheRead')}{' '}
        <b>{n(totals?.cachedInputTokens ?? usage?.cachedInputTokens)}</b>
      </span>
      <span>
        {t('desktop.developerTools.output')} <b>{n(totals?.outputTokens ?? usage?.outputTokens)}</b>
      </span>
      {totals && (
        <span>
          {t('desktop.developerTools.recordsWithUsage')}{' '}
          <b>
            {totals.usageCalls}/{totals.calls}
          </b>
        </span>
      )}
    </div>
  );
}

const triggerLabel = (kind: NonNullable<ModelUsageOperation['trigger']>['kind']) =>
  ({
    human: t('desktop.developerTools.triggerUser'),
    event: t('desktop.developerTools.triggerEvent'),
    platform: t('desktop.developerTools.triggerPlatform'),
    session: t('desktop.developerTools.triggerSession'),
  })[kind];

type Activity =
  | { id: string; at: string; kind: 'user'; text: string }
  | { id: string; at: string; kind: 'tool'; text: string; failed?: boolean; elapsedMs?: number }
  | { id: string; at: string; kind: 'request'; call?: ModelUsageCall | undefined; index: number };

function runActivity(
  run: ConversationRun | undefined,
  requests: ObservedRequest[],
  hasUserPreview: boolean,
) {
  const activity: Activity[] = requests.map((capture, index) => ({
    id: capture.id,
    at: capture.capturedAt,
    kind: 'request',
    call: capture.call,
    index,
  }));
  const toolStarts = new Map<string, number>();
  for (const message of run?.messages ?? []) {
    for (const [index, part] of message.content.entries()) {
      const id = message.id + ':' + index;
      if (part.type === 'tool_call' || part.type === 'tool_result') {
        const timestamp = Date.parse(message.createdAt);
        if (part.type === 'tool_call') toolStarts.set(part.callId, timestamp);
        const elapsed = timestamp - (toolStarts.get(part.callId) ?? timestamp);
        activity.push({
          id,
          at: message.createdAt,
          kind: 'tool',
          text: part.name,
          ...(part.type === 'tool_result'
            ? { failed: part.isError, ...(elapsed > 0 ? { elapsedMs: elapsed } : {}) }
            : {}),
        });
      } else if (
        part.type === 'text' &&
        message.role === 'user' &&
        message.origin.kind === 'human' &&
        (!hasUserPreview || message.id !== run?.messages[0]?.id) &&
        part.text.trim()
      ) {
        activity.push({
          id,
          at: message.createdAt,
          kind: 'user',
          text: part.text.slice(0, 160).replace(/\s+/g, ' ').trim(),
        });
      }
    }
  }
  return activity.sort((a, b) => a.at.localeCompare(b.at));
}

function ModelInspector({ captureEnabled }: { captureEnabled: boolean | undefined }) {
  const [days, setDays] = useState(7);
  const [revision, setRevision] = useState(0);
  const [report, setReport] = useState<ModelUsageReport>();
  const [error, setError] = useState('');
  const [stage, setStage] = useState<ModelUsageStage | ''>('');
  const [sessionId, setSessionId] = useState('');
  const [selected, setSelected] = useState<{ operationId: string; requestId?: string }>();
  const [conversationError, setConversationError] = useState('');
  const [operations, setOperations] = useState<{
    key: string;
    result?: Awaited<ReturnType<typeof client.modelUsageOperations>>;
  }>();
  const [runDetail, setRunDetail] = useState<{ id: string; run?: ConversationRun }>();
  const endDate = dateText(new Date());
  const startDate = moveDate(endDate, 1 - days);
  const utcOffsetMinutes = -new Date().getTimezoneOffset();
  useEffect(() => {
    let live = true;
    setError('');
    client.modelUsage({ startDate, endDate, utcOffsetMinutes }).then(
      (value) => {
        if (live) setReport(value);
      },
      () => {
        if (live) setError(t('desktop.developerTools.couldNotLoadUsage'));
      },
    );
    return () => {
      live = false;
    };
  }, [startDate, endDate, utcOffsetMinutes, revision]);

  const sessions = new Map<string, ModelUsageReport['groups']>();
  const stages = new Map<ModelUsageStage, ModelUsageReport['groups']>([
    ['memory_generation', []],
    ['memory_graph', []],
  ]);
  for (const group of report?.groups ?? []) {
    const sessionGroups = sessions.get(group.sessionId) ?? [];
    sessionGroups.push(group);
    sessions.set(group.sessionId, sessionGroups);
    if (sessionId && group.sessionId !== sessionId) continue;
    const stageGroups = stages.get(group.stage) ?? [];
    stageGroups.push(group);
    stages.set(group.stage, stageGroups);
  }
  const availableStages = [...stages].map(([key, groups]) => ({
    key,
    total: sumUsageTotals(groups.map((group) => group.totals)).totalTokens,
  }));
  const sessionOptions = [...sessions]
    .map(([id, groups]) => ({
      id,
      title:
        groups.find((group) => group.stage === group.scenario)?.title ||
        groups[0]!.title ||
        stageLabel(groups[0]!.stage),
      total: sumUsageTotals(groups.map((group) => group.totals)).totalTokens,
    }))
    .sort((a, b) => (b.total ?? -1) - (a.total ?? -1));
  const filteredTotals = report
    ? sumUsageTotals(
        report.groups
          .filter(
            (group) =>
              (!sessionId || group.sessionId === sessionId) && (!stage || group.stage === stage),
          )
          .map((group) => group.totals),
      )
    : undefined;

  const operationsKey = JSON.stringify([
    sessionId,
    stage,
    startDate,
    endDate,
    utcOffsetMinutes,
    revision,
  ]);
  useEffect(() => {
    let live = true;
    client
      .modelUsageOperations({
        ...(sessionId ? { sessionId } : {}),
        ...(stage ? { stage } : {}),
        startDate,
        endDate,
        utcOffsetMinutes,
      })
      .then(
        (result) => {
          if (live) setOperations({ key: operationsKey, result });
        },
        () => {
          if (live) setOperations({ key: operationsKey });
        },
      );
    return () => {
      live = false;
    };
  }, [sessionId, stage, startDate, endDate, utcOffsetMinutes, operationsKey]);
  const loaded = operations?.key === operationsKey ? operations : undefined;
  const items = loaded?.result?.items ?? [];
  const operation = items.find((item) => item.id === selected?.operationId) ?? items[0];
  const requests = operation ? retainedRequests(operation) : [];
  const request = requests.find((item) => item.id === selected?.requestId) ?? requests.at(-1);
  const operationSession = operation?.sessionId ?? '';
  const isRun = operation?.id.startsWith('run:') === true;
  const canOpenConversation =
    /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(operationSession) &&
    (operation?.scenario === 'main_chat' ||
      operation?.scenario === 'goal_chat' ||
      operation?.scenario === 'side_chat' ||
      operation?.stage === 'memory_recall' ||
      operation?.stage === 'memory_embedding');
  const runId = isRun && canOpenConversation ? operation?.id.slice(4) : undefined;
  useEffect(() => {
    if (!runId) return;
    let live = true;
    client.run(operationSession, runId).then(
      (run) => {
        if (live) setRunDetail({ id: runId, run });
      },
      () => {
        if (live) setRunDetail({ id: runId });
      },
    );
    return () => {
      live = false;
    };
  }, [operationSession, runId, revision]);

  function selectRecord(operationId: string, requestId?: string) {
    setSelected({ operationId, ...(requestId ? { requestId } : {}) });
    setConversationError('');
  }
  return (
    <>
      <div className="developer-toolbar">
        <div className="developer-session-picker">
          <span>{t('desktop.developerTools.conversationFilter')}</span>
          <UiSelect
            appearance="compact"
            label={t('desktop.developerTools.conversationFilter')}
            value={sessionId || 'all-sessions'}
            onChange={(next) => {
              setSessionId(next === 'all-sessions' ? '' : next);
              setStage('');
              setSelected(undefined);
              setConversationError('');
            }}
            options={[
              { value: 'all-sessions', label: t('desktop.developerTools.allConversations') },
              ...(sessionId && !sessions.has(sessionId)
                ? [
                    {
                      value: sessionId,
                      label: t('desktop.developerTools.conversationWithoutUsage'),
                    },
                  ]
                : []),
              ...sessionOptions.map(({ id, title, total }) => ({
                value: id,
                label: `${title} · ${n(total)} Token`,
              })),
            ]}
          />
        </div>
        <UiSelect
          appearance="compact"
          label={t('desktop.developerTools.dateRange')}
          value={String(days)}
          onChange={(next) => {
            setReport(undefined);
            setDays(Number(next));
          }}
          options={[1, 7, 30].map((day) => ({
            value: String(day),
            label: t('settings.modelUsage.lastDays', { d: day }),
          }))}
        />
        <UiSelect
          className="developer-stage-picker"
          appearance="compact"
          label={t('desktop.developerTools.filterByStage')}
          value={stage || 'all-stages'}
          onChange={(next) => {
            setSelected(undefined);
            setStage(next === 'all-stages' ? '' : (next as ModelUsageStage));
          }}
          options={[
            { value: 'all-stages', label: t('desktop.developerTools.allStages') },
            ...(stage && !stages.has(stage) ? [{ value: stage, label: stageLabel(stage) }] : []),
            ...availableStages.map(({ key, total }) => ({
              value: key,
              label: `${stageLabel(key)} · ${n(total)} Token`,
            })),
          ]}
        />
        <IconButton
          icon="refresh"
          label={t('settings.modelUsage.refreshModelUsage')}
          onClick={() => setRevision((value) => value + 1)}
        />
      </div>
      {error && <FeedbackToast tone="danger">{error}</FeedbackToast>}
      {filteredTotals ? <UsageNumbers totals={filteredTotals} /> : <UsageNumbers />}
      <div className="developer-split">
        <aside
          className="developer-scroll developer-browser"
          aria-label={t('desktop.developerTools.recentModelCalls')}
        >
          <div className="developer-list-head">
            <strong>{t('desktop.developerTools.recentModelCalls')}</strong>
            {loaded?.result && (
              <span>{t('desktop.developerTools.operationCount', { count: items.length })}</span>
            )}
          </div>
          {!loaded ? (
            <p className="developer-note" role="status">
              {t('desktop.developerTools.loadingOperations')}
            </p>
          ) : !loaded.result ? (
            <FeedbackToast tone="danger">
              {t('desktop.developerTools.couldNotLoadOperations')}
            </FeedbackToast>
          ) : !items.length ? (
            <p className="developer-note">
              {t('desktop.developerTools.noUsageRecordsInThisRange')}
            </p>
          ) : (
            <ul className="developer-operations">
              {items.map((item) => {
                const active = operation?.id === item.id;
                const calls = retainedRequests(item);
                const run = item.id.startsWith('run:');
                const stageName = stageLabel(item.stage);
                const title = item.title || stageName;
                const tokens = item.usage
                  ? n(item.usage.inputTokens + item.usage.outputTokens)
                  : '—';
                const child =
                  active && runDetail?.id === item.id.slice(4) ? runDetail.run : undefined;
                const activity = runActivity(child, calls, item.trigger?.kind === 'human');
                return (
                  <li className="developer-operation" data-active={active} key={item.id}>
                    <button
                      className="developer-operation-row"
                      aria-pressed={active && !request}
                      onClick={() => selectRecord(item.id)}
                    >
                      <span className="developer-item-label">
                        <strong data-ui-tooltip={title}>{title}</strong>
                        <small>
                          {(title === stageName ? '' : stageName + ' · ') + (item.model ?? '—')}
                        </small>
                      </span>
                      <span className="developer-operation-meta">
                        <b data-ui-tooltip={run ? t('desktop.developerTools.runUsage') : undefined}>
                          {tokens} Token
                        </b>
                        <time dateTime={item.occurredAt} data-ui-tooltip={item.occurredAt}>
                          {observationTime(item.occurredAt)}
                        </time>
                      </span>
                    </button>
                    {item.trigger && (
                      <div className="developer-activity developer-trigger">
                        <span
                          className="developer-activity-kind"
                          data-kind={item.trigger.kind === 'human' ? 'user' : 'trigger'}
                        >
                          {triggerLabel(item.trigger.kind)}
                        </span>
                        {item.trigger.summary && (
                          <span data-ui-tooltip={item.trigger.summary}>{item.trigger.summary}</span>
                        )}
                      </div>
                    )}
                    {(active || calls.length > 0) && activity.length > 0 && (
                      <ul
                        className="developer-activity-list"
                        aria-label={t('desktop.developerTools.runActivity')}
                      >
                        {activity.map((step) => (
                          <li key={step.id}>
                            {step.kind === 'request' ? (
                              <button
                                className="developer-activity developer-request"
                                aria-pressed={request?.id === step.id}
                                onClick={() => selectRecord(item.id, step.id)}
                              >
                                <span className="developer-activity-kind" data-kind="request">
                                  {requestLabel(step.index)}
                                </span>
                                {step.call?.usage && (
                                  <span>{n(totalFor(step.call.usage))} Token</span>
                                )}
                                <time dateTime={step.at} data-ui-tooltip={step.at}>
                                  {observationTime(step.at, true)}
                                </time>
                              </button>
                            ) : (
                              <div className="developer-activity">
                                <span
                                  className="developer-activity-kind"
                                  data-kind={
                                    step.kind === 'tool' && step.failed ? 'tool-error' : step.kind
                                  }
                                >
                                  {t(
                                    step.kind === 'user'
                                      ? 'desktop.developerTools.triggerUser'
                                      : step.failed === undefined
                                        ? 'desktop.developerTools.toolCall'
                                        : step.failed
                                          ? 'desktop.developerTools.toolFailed'
                                          : 'desktop.developerTools.toolReturned',
                                  )}
                                </span>
                                <span data-ui-tooltip={step.text}>
                                  {step.text}
                                  {step.kind === 'tool' &&
                                    step.elapsedMs !== undefined &&
                                    ' · ' +
                                      (step.elapsedMs >= 1000
                                        ? (step.elapsedMs / 1000).toFixed(1) + ' s'
                                        : String(step.elapsedMs) + ' ms')}
                                </span>
                                <time dateTime={step.at} data-ui-tooltip={step.at}>
                                  {observationTime(step.at)}
                                </time>
                              </div>
                            )}
                          </li>
                        ))}
                      </ul>
                    )}
                    {active && runId && runDetail?.id === runId && !runDetail.run && (
                      <p className="developer-note">
                        {t('desktop.developerTools.runStepsUnavailable')}
                      </p>
                    )}
                    {run && !calls.length && item.prompts.length > 0 && (
                      <div className="developer-activity developer-trigger">
                        <span>{t('desktop.developerTools.hhDispatchInput')}</span>
                      </div>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
          {loaded?.result?.hasMore && (
            <p className="developer-note">
              {t('desktop.developerTools.showingTheLatest100OperationsTotalsInclude')}
            </p>
          )}
        </aside>
        <div className="developer-scroll developer-inspector">
          {operation && (
            <>
              <header className="developer-record-head">
                <div className="developer-record-title">
                  <div>
                    <h2>
                      {request
                        ? requestLabel(requests.indexOf(request))
                        : operation.title || stageLabel(operation.stage)}
                    </h2>
                    <p>
                      {request && (operation.title || stageLabel(operation.stage)) + ' · '}
                      <time dateTime={request?.capturedAt ?? operation.occurredAt}>
                        {new Date(request?.capturedAt ?? operation.occurredAt).toLocaleDateString(
                          desktopLanguage(),
                        )}{' '}
                        {observationTime(request?.capturedAt ?? operation.occurredAt, !!request)}
                      </time>
                      {' · '}
                      {operation.model ?? '—'}
                    </p>
                  </div>
                  {canOpenConversation && (
                    <button
                      onClick={() => {
                        setConversationError('');
                        void openObservedConversation(operationSession).catch(() =>
                          setConversationError(
                            t('desktop.developerTools.couldNotOpenConversation'),
                          ),
                        );
                      }}
                    >
                      {t('desktop.developerTools.openConversation')}
                    </button>
                  )}
                </div>
                {conversationError && (
                  <FeedbackToast tone="danger">{conversationError}</FeedbackToast>
                )}
              </header>
              {isRun && (
                <p className="developer-note developer-run-caption">
                  {t('desktop.developerTools.runUsage')}
                  {request && ' · ' + n(totalFor(operation.usage)) + ' Token'}
                </p>
              )}
              {request && (
                <p className="developer-note developer-run-caption">
                  {t('desktop.developerTools.requestUsage')}
                  {request.call &&
                    ' · ' +
                      t(
                        request.call.status === 'completed'
                          ? 'desktop.developerTools.requestCompleted'
                          : request.call.status === 'failed'
                            ? 'desktop.developerTools.requestFailed'
                            : 'desktop.developerTools.requestIncomplete',
                      )}
                  {request.call?.finishReason && ' · ' + request.call.finishReason}
                  {request.call?.httpStatus && ' · HTTP ' + request.call.httpStatus}
                </p>
              )}
              <UsageNumbers usage={request ? (request.call?.usage ?? null) : operation.usage} />
              <PromptInspector
                key={operationsKey + operation.id + (request?.id ?? '')}
                operation={operation}
                request={request}
                captureEnabled={captureEnabled}
              />
            </>
          )}
        </div>
      </div>
    </>
  );
}

function DeveloperToolsContent() {
  const [tab, setTab] = useState<'models' | 'trace'>('models');
  const [settings, setSettings] = useState<PromptCaptureSettings>();
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState(false);
  const initialCapture = useRef<Promise<PromptCaptureSettings> | undefined>(undefined);
  useEffect(() => {
    let live = true;
    // StrictMode replays the effect. One open sends one idempotent enable request.
    initialCapture.current ??= client.promptCaptureSettings(true);
    initialCapture.current.then(
      (value) => {
        if (live) setSettings(value);
      },
      () => {
        if (live) setError(true);
      },
    );
    return () => {
      live = false;
    };
  }, []);
  async function toggleCapture() {
    setSaving(true);
    setError(false);
    try {
      setSettings(await client.promptCaptureSettings(!settings?.enabled));
    } catch {
      setError(true);
    } finally {
      setSaving(false);
    }
  }
  return (
    <Tabs
      className="developer-tabs hh-underline-tabs"
      variant="secondary"
      selectedKey={tab}
      onSelectionChange={(key) => setTab(key === 'trace' ? 'trace' : 'models')}
    >
      <Tabs.ListContainer>
        <Tabs.List aria-label={t('desktop.developerTools.developerToolsViews')}>
          <Tabs.Tab id="models">
            {t('desktop.developerTools.modelObservations')}
            <Tabs.Indicator />
          </Tabs.Tab>
          <Tabs.Tab id="trace">
            {t('desktop.developerTools.runtimeTrace')}
            <Tabs.Indicator />
          </Tabs.Tab>
        </Tabs.List>
      </Tabs.ListContainer>
      <label
        className="developer-capture-toggle"
        data-ui-tooltip={t('desktop.developerTools.captureOnOpen')}
      >
        <UiSwitch
          as="input"
          aria-label={t('desktop.developerTools.retainPromptsLocally')}
          checked={settings?.enabled ?? false}
          disabled={saving || (!settings && !error)}
          onChange={() => void toggleCapture()}
        />
        {t(
          settings?.enabled
            ? 'desktop.developerTools.captureOn'
            : 'desktop.developerTools.retainPromptsLocally',
        )}
      </label>
      {error && (
        <FeedbackToast tone="danger">
          {t('desktop.developerTools.couldNotChangeCaptureSettings')}
        </FeedbackToast>
      )}
      <Tabs.Panel id={tab}>
        {tab === 'models' ? (
          <ModelInspector captureEnabled={settings?.enabled} />
        ) : (
          <RuntimeTracePanel />
        )}
      </Tabs.Panel>
      {settings && (
        <footer className="developer-footer">
          {t('desktop.developerTools.retentionLimits', {
            days: settings.retentionDays,
            totalMiB: settings.maxTotalBytes / 1048576,
            captureKiB: settings.maxCaptureBytes / 1024,
          })}
          {settings.enabled && ' · ' + t('desktop.developerTools.captureContinuesAfterClose')}
        </footer>
      )}
    </Tabs>
  );
}

export function DeveloperToolsWindow() {
  const [state, setState] = useState<'loading' | 'ready' | 'unavailable'>('loading');
  useEffect(() => {
    let live = true;
    const close = () => {
      void window.webkit?.messageHandlers?.hh
        ?.postMessage({ method: 'closeDeveloperTools' })
        .catch(() => {});
    };
    const keyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.repeat) return;
      if (
        event.key === 'Escape' ||
        (event.ctrlKey && event.shiftKey && event.key.toLowerCase() === 'p')
      ) {
        event.preventDefault();
        close();
      }
    };
    window.addEventListener('keydown', keyDown);
    window.addEventListener('hh-session-expired', close);
    accountRequest('session').then(
      (status) => {
        if (!live) return;
        rememberIdentity(status);
        setState(status.revision ? 'ready' : 'unavailable');
      },
      () => {
        if (live) setState('unavailable');
      },
    );
    return () => {
      live = false;
      window.removeEventListener('keydown', keyDown);
      window.removeEventListener('hh-session-expired', close);
    };
  }, []);

  return (
    <main
      className="developer-tools developer-tools-window"
      aria-label={t('desktop.developerTools.developerTools')}
    >
      {state === 'ready' ? (
        <DeveloperToolsContent />
      ) : (
        <>
          {state === 'loading' ? (
            <p className="developer-empty" role="status">
              {t('desktop.developerTools.loadingUsage')}
            </p>
          ) : (
            <FeedbackToast tone="danger">
              {t('desktop.developerTools.couldNotLoadUsage')}
            </FeedbackToast>
          )}
        </>
      )}
    </main>
  );
}

export function DeveloperTools({ onClose }: { onClose(): void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const title = useRef<HTMLHeadingElement>(null);
  const initialFocus = useRef(document.activeElement);
  const drag = useRef<{ x: number; y: number } | undefined>(undefined);
  useEffect(() => {
    const opened = dialog.current;
    const previous = initialFocus.current;
    title.current?.focus();
    return () => {
      if (opened?.contains(document.activeElement) || document.activeElement === document.body)
        (previous as HTMLElement | null)?.focus();
    };
  }, []);
  return createPortal(
    <dialog
      open
      ref={dialog}
      className="developer-tools"
      aria-labelledby="developer-tools-title"
      onKeyDown={(e) => {
        if (e.key === 'Escape') {
          e.preventDefault();
          e.stopPropagation();
          onClose();
        }
      }}
    >
      <div
        className="developer-title"
        onPointerDown={(e) => {
          if (e.button !== 0 || (e.target as Element).closest('button')) return;
          const rect = dialog.current!.getBoundingClientRect();
          drag.current = { x: e.clientX - rect.left, y: e.clientY - rect.top };
          e.currentTarget.setPointerCapture(e.pointerId);
        }}
        onPointerMove={(e) => {
          if (!drag.current || !dialog.current) return;
          const panel = dialog.current;
          panel.style.right = 'auto';
          panel.style.bottom = 'auto';
          panel.style.left =
            Math.max(
              0,
              Math.min(window.innerWidth - panel.offsetWidth, e.clientX - drag.current.x),
            ) + 'px';
          panel.style.top =
            Math.max(
              0,
              Math.min(window.innerHeight - panel.offsetHeight, e.clientY - drag.current.y),
            ) + 'px';
        }}
        onLostPointerCapture={() => {
          drag.current = undefined;
        }}
      >
        <h2 id="developer-tools-title" ref={title} tabIndex={-1}>
          {t('desktop.developerTools.developerTools')}
        </h2>
        <button aria-label={t('desktop.developerTools.closeDeveloperTools')} onClick={onClose}>
          ×
        </button>
      </div>
      <DeveloperToolsContent />
    </dialog>,
    document.body,
  );
}
