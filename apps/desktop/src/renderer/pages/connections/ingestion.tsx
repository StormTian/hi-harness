import { FeedbackToast } from '../../ui/result-toast.js';
import { ScrollLoader } from '../../ui/scroll-loader.js';
import { OverlayPresence } from '../../ui/overlay-presence.js';
import { desktopBridge, windowsHost } from '../../host/desktop-bridge.js';
import { desktopLanguage, t } from '../../i18n/locale.js';
import { useEffect, useRef, useState } from 'react';
import { TextArea } from '@heroui/react/textarea';
import type {
  ChannelConnectionView,
  EventRecord,
  GoalSummary,
  MessageEventReference,
} from '@hi-harness/contracts';
import type { IngestionClient } from '@hi-harness/client-sdk';
import { client, ingestionClient } from '../../host/chat-client.js';
import { trackQuery } from '../../host/analytics.js';
import { recordMonitoringView } from '../../host/monitoring.js';
import {
  nativeDesktop,
  notificationStatus,
  type DesktopStatus,
} from '../../host/native-channels.js';
import { desktopIdentity } from '../../host/account-client.js';
import {
  compareEvents,
  decisionLabels,
  eventContent,
  eventState,
  webhookJson,
  needsReceiptReview,
} from '../chat/activity.js';
import { Drawer, Icon, IconButton } from '../../ui/components.js';
import { DecisionRequestDrawer, RequestOriginal } from '../chat/cards/decision-request.js';
import { copyRequest } from '../chat/event-reference.js';
import { MessageMarkdown } from '../chat/messages/message-markdown.js';
import { UiSelect } from '../../ui/ui-select.js';
import { LoadingLabel } from '../../ui/loading.js';
import { HoverPopover, useRowPopover } from '../../ui/hover-popover.js';

type ActivityClient = Pick<
  IngestionClient,
  'events' | 'event' | 'eventRequest' | 'deliveryStatus' | 'retry' | 'deliver'
>;
function nativeCall<T>(method: keyof ActivityClient, input?: { id?: string; cursor?: string }) {
  return desktopBridge()!.postMessage({
    method,
    ...input,
    identity: desktopIdentity(),
  }) as Promise<T>;
}
const activity: ActivityClient = nativeDesktop
  ? {
      events: ({ cursor }) => nativeCall('events', cursor ? { cursor } : undefined),
      event: (id) => nativeCall('event', { id }),
      eventRequest: (id) => nativeCall('eventRequest', { id }),
      deliveryStatus: () => nativeCall('deliveryStatus'),
      retry: (id) => nativeCall('retry', { id }),
      deliver: (id) => nativeCall('deliver', { id }),
    }
  : ingestionClient;
const supportsActivity = nativeDesktop || Boolean(windowsHost());
const errors: Record<string, string> = {
  get native_required() {
    return t('settings.ingestion.openHhOnYourDesktop');
  },
  get service_unavailable() {
    return t('settings.ingestion.startTheLocalServiceTo');
  },
  get unauthenticated() {
    return t('settings.ingestion.desktopConnectionAuthenticationFailedCheck');
  },
  get unauthorized() {
    return t('settings.ingestion.sourceAuthorizationFailedCheckPermissions');
  },
  get gateway_http_401() {
    return t('settings.ingestion.accessWasDeniedCheckThe');
  },
  get gateway_http_404() {
    return t('settings.ingestion.configureAnIngestionSourceAnd');
  },
  get gateway_http_409() {
    return t('settings.ingestion.couldNotPerformThisAction');
  },
  get gateway_http_503() {
    return t('settings.ingestion.theSourceServiceIsUnavailable');
  },
};
function errorText(error: unknown) {
  const code = error instanceof Error ? error.message : String(error);
  return errors[code] ?? t('settings.ingestion.theActionDidNotComplete');
}
const formatTime = (value: string) =>
  new Date(value).toLocaleString(desktopLanguage(), { hour12: false });

export function IngestionPanel({
  goals,
  onOpenMain,
  onOpenProgress,
}: {
  goals: readonly GoalSummary[];
  onOpenMain(): void;
  onOpenProgress(): void;
}) {
  const loadedMore = useRef(false);
  const loadingPage = useRef(false);
  const [pageBusy, setPageBusy] = useState(false);
  const [pageError, setPageError] = useState(false);
  const selectedId = useRef('');
  const [catalog, setCatalog] = useState<ChannelConnectionView[]>([]);
  const [desktop, setDesktop] = useState<DesktopStatus>();
  const [records, setRecords] = useState<EventRecord[]>([]);
  const menuFor = useRowPopover();
  const [loaded, setLoaded] = useState(false);
  const recordsRef = useRef(records);
  const [cursor, setCursor] = useState<string>();
  const [deliveryReady, setDeliveryReady] = useState(false);
  const [processingMode, setProcessingMode] =
    useState<import('@hi-harness/contracts').EventProcessingSettings['mode']>();
  const [mainUnavailable, setMainUnavailable] = useState(false);
  const [decisionReady, setDecisionReady] = useState(false);
  const [error, setError] = useState('');
  const [refreshError, setRefreshError] = useState('');
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);
  const [selected, setSelected] = useState<EventRecord>();
  useEffect(() => recordMonitoringView('activity', selected?.eventId), [selected?.eventId]);
  const [requestEventId, setRequestEventId] = useState<string>();
  const [goalNames, setGoalNames] = useState<Record<string, string>>({});
  const [goalNamesError, setGoalNamesError] = useState(false);
  const [attentionEvent, setAttentionEvent] = useState<EventRecord>();
  const [attentionGoalId, setAttentionGoalId] = useState('');
  const [attentionNote, setAttentionNote] = useState('');
  const [attentionBusy, setAttentionBusy] = useState(false);
  const [attentionError, setAttentionError] = useState('');
  const attentionSubmission = useRef<{
    text: string;
    displayText: string;
    clientMessageId: string;
    eventReference: MessageEventReference;
  }>(undefined);
  const attentionSending = useRef(false);
  const activeGoals = goals.filter((goal) => goal.state === 'active');
  function openAttention(record: EventRecord) {
    setAttentionEvent(record);
    setAttentionGoalId('');
    setAttentionNote('');
    setAttentionError('');
    attentionSubmission.current = undefined;
  }
  async function submitAttention() {
    const goal = activeGoals.find((goal) => goal.goalId === attentionGoalId);
    if (!attentionEvent || !goal || attentionSending.current) return;
    attentionSending.current = true;
    setAttentionBusy(true);
    setAttentionError('');
    try {
      const main = await client.mainConversation();
      if (!attentionSubmission.current) {
        const decisionBatchId = attentionEvent.evaluation?.batchId;
        if (!decisionBatchId) {
          setAttentionError(t('settings.ingestion.thisDecisionHasNoSaved'));
          return;
        }
        const eventReference = {
          eventId: attentionEvent.eventId,
          title: eventContent(attentionEvent).title,
          decisionBatchId,
        };
        const draft = await client.goalAttentionDraft(goal.goalId, {
          note: attentionNote,
          eventReference,
        });
        attentionSubmission.current = {
          ...draft,
          clientMessageId: crypto.randomUUID(),
          eventReference,
        };
        // A retry reuses this submission after an unconfirmed delivery.
        trackQuery({ page: 'activity', type: 'goal_attention' });
      }
      const submission = attentionSubmission.current;
      await client.send(
        main.conversationId,
        submission.text,
        submission.clientMessageId,
        submission.displayText,
        undefined,
        undefined,
        submission.eventReference,
      );
    } catch {
      setAttentionError(
        attentionSubmission.current
          ? t('settings.ingestion.deliveryIsUnconfirmedCheckMain')
          : t('settings.ingestion.couldNotLoadTheDecision'),
      );
      return;
    } finally {
      attentionSending.current = false;
      setAttentionBusy(false);
    }
    onOpenMain();
  }
  const goalVersions = goals.map((goal) => `${goal.goalId}:${goal.revision}`).join(',');
  selectedId.current = selected?.eventId ?? '';
  recordsRef.current = records;
  useEffect(() => {
    let stopped = false;
    Promise.all(goals.map((goal) => client.goal(goal.goalId)))
      .then((items) => {
        if (!stopped) {
          setGoalNames(Object.fromEntries(items.map((goal) => [goal.goalSessionId, goal.title])));
          setGoalNamesError(false);
        }
      })
      .catch(() => !stopped && setGoalNamesError(true));
    return () => {
      stopped = true;
    };
  }, [goalVersions]);

  async function refresh() {
    if (!supportsActivity) return;
    let nativeError = '';
    try {
      if (nativeDesktop) setDesktop(await notificationStatus());
    } catch (error) {
      nativeError = errorText(error);
    }
    try {
      const id = selectedId.current;
      const [page, delivery, catalog] = await Promise.all([
        activity.events({ limit: 50 }),
        activity.deliveryStatus(),
        client.connections(),
      ]);
      const latestIds = new Set(page.items.map((record) => record.eventId));
      const refreshIds = new Set(
        recordsRef.current
          .filter(
            (record) =>
              !latestIds.has(record.eventId) &&
              (!record.evaluation ||
                record.evaluation.status === 'pending' ||
                record.evaluation.decisions.some((decision) => decision.tag === 'wait') ||
                (record.evaluation.decisions.some((decision) => decision.tag === 'do') &&
                  record.delivery?.status !== 'accepted')),
          )
          .map((record) => record.eventId),
      );
      if (id) refreshIds.add(id);
      const details = await Promise.all([...refreshIds].map((id) => activity.event(id)));
      const updates = [...page.items, ...details];
      setRecords((current) =>
        [
          ...new Map([...current, ...updates].map((record) => [record.eventId, record])).values(),
        ].sort(compareEvents),
      );
      const detail = details.find((record) => record.eventId === id);
      if (id === selectedId.current && detail) setSelected(detail);
      if (!loadedMore.current) setCursor(page.nextCursor);
      setCatalog(catalog);
      setDeliveryReady(delivery.configured);
      setProcessingMode(delivery.processing?.mode);
      setMainUnavailable(Boolean(delivery.mainUnavailable));
      setDecisionReady(
        delivery.processing
          ? delivery.processing.mode !== 'collect' && !delivery.mainUnavailable
          : delivery.decisionConfigured !== false,
      );
      setLoaded(true);
      setRefreshError(nativeError);
    } catch (error) {
      setRefreshError(errorText(error));
    }
  }
  useEffect(() => {
    let stopped = false;
    let timer: ReturnType<typeof setTimeout>;
    async function poll() {
      await refresh();
      if (!stopped && supportsActivity) timer = setTimeout(() => void poll(), 4000);
    }
    void poll();
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }, []);
  async function act(operation: () => Promise<unknown>, message = '') {
    setBusy(true);
    setError('');
    setNotice('');
    try {
      await operation();
      setNotice(message);
      await refresh();
    } catch (error) {
      setError(errorText(error));
      await refresh();
    } finally {
      setBusy(false);
    }
  }
  const connections = new Map(catalog.map((item) => [item.connectionId, item]));
  const sourceName = (record: EventRecord) => {
    const { app, detail } = record.received.event.client;
    const connection =
      typeof detail.connection_id === 'string' ? connections.get(detail.connection_id) : undefined;
    if (connection?.presentation.userCreated) {
      return (
        <span className="webhook-source">
          <img src={connection.identity?.logo ?? connection.presentation.logo} alt="" />
          {connection.identity?.name ?? connection.presentation.name}
        </span>
      );
    }
    const names = Object.fromEntries(
      catalog.flatMap((item) =>
        item.presentation.sources.map((source) => [source.id, source.name]),
      ),
    );
    return names[app] ?? (typeof detail?.app_name === 'string' ? detail.app_name : app);
  };
  const stateLabel = (record: EventRecord) =>
    desktop?.verification &&
    record.delivery?.status === 'accepted' &&
    record.evaluation?.decisions.some((decision) => decision.tag === 'do')
      ? t('settings.ingestion.handoffUnconfirmed')
      : eventState(record, decisionReady);
  const targetName = (type: string, id: string) =>
    type === 'main_session'
      ? t('settings.ingestion.mainChat')
      : (goalNames[id] ?? t('settings.ingestion.goalDetailsUnavailable'));
  const content = selected && eventContent(selected);
  const receiptNeedsReview = selected && needsReceiptReview(selected);
  const displayError = error || refreshError;
  const displayNotice = notice;
  return (
    <section
      className="page ingestion-page grouped-settings"
      aria-label={t('settings.ingestion.activity')}
    >
      {!supportsActivity && (
        <div className="settings-group activity-empty">
          <Icon name="clock" />
          <div>
            <h2>{t('settings.ingestion.viewActivityInTheDesktop')}</h2>
            <p>{t('settings.ingestion.receivedMessagesAndEventsAre')}</p>
          </div>
        </div>
      )}
      {loaded && (!decisionReady || !deliveryReady || desktop?.verification) && (
        <p className="activity-availability">
          {!decisionReady && (
            <span>
              {t(
                mainUnavailable
                  ? 'events.unavailable'
                  : 'settings.ingestion.automaticDecisionsAreDisabled',
              )}
            </span>
          )}
          {(!deliveryReady || desktop?.verification) && (
            <span>{t('settings.ingestion.theGoalExecutionServiceIs')}</span>
          )}
        </p>
      )}
      {displayError && <FeedbackToast tone="danger">{displayError}</FeedbackToast>}
      {displayNotice && <FeedbackToast>{displayNotice}</FeedbackToast>}
      <div className="event-list settings-group">
        {supportsActivity && !loaded && !displayError && (
          <p role="status">
            <LoadingLabel>{t('desktop.action.loading')}</LoadingLabel>
          </p>
        )}
        {loaded && !displayError && records.length === 0 && (
          <div className="activity-empty">
            <Icon name="clock" />
            <div>
              <h2>{t('settings.ingestion.noActivityYet')}</h2>
              <p>{t('settings.ingestion.incomingMailMessagesAndOther')}</p>
            </div>
          </div>
        )}
        {records.map((record) => {
          const item = eventContent(record);
          const decisions =
            record.evaluation?.status === 'decided' ? record.evaluation.decisions : undefined;
          const judgment = decisions
            ? decisions.some((decision) => decision.tag === 'do')
              ? t('settings.ingestion.notify')
              : decisions.some((decision) => decision.tag === 'wait')
                ? t('settings.ingestion.waitForMoreInformation')
                : t('settings.ingestion.skipNotification')
            : stateLabel(record);
          const actionsLabel = t('settings.ingestion.activityActions', { title: item.title });
          return (
            <article className="event-row" key={record.eventId}>
              <span className="event-timeline-node" aria-hidden="true" />
              <div className="event-summary-text">
                <div className="event-meta">
                  {item.sender && item.sender !== sourceName(record) && <span>{item.sender}</span>}
                  <span className="event-source">{sourceName(record)}</span>
                  <time dateTime={record.received.event.timestamp}>
                    {formatTime(record.received.event.timestamp)}
                  </time>
                </div>
                <strong className="event-heading">{item.title}</strong>
                {item.text && item.text !== item.title && (!item.webhook || item.heading) && (
                  <span className="event-preview">{item.text.slice(0, 400)}</span>
                )}
              </div>
              <span
                className={
                  'event-status-value ' +
                  (decisions?.some((decision) => decision.tag === 'do') ? 'active' : '')
                }
              >
                {judgment}
              </span>
              <HoverPopover
                {...menuFor(record.eventId)}
                kind="menu"
                label={actionsLabel}
                className="activity-actions-popover"
                trigger={
                  <IconButton
                    className="event-menu-trigger"
                    icon="more"
                    label={actionsLabel}
                    title=""
                  />
                }
              >
                {(close) => (
                  <>
                    <button
                      type="button"
                      role="menuitem"
                      disabled={busy}
                      onClick={() => {
                        close();
                        void act(async () => setSelected(await activity.event(record.eventId)));
                      }}
                    >
                      <Icon name="list" />
                      {t('settings.refinement.details')}
                    </button>
                    {record.evaluation && (
                      <button
                        type="button"
                        role="menuitem"
                        onClick={() => {
                          close();
                          setRequestEventId(record.eventId);
                        }}
                      >
                        <Icon name="file" />
                        {t('settings.ingestion.originalRequest')}
                      </button>
                    )}
                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => {
                        close();
                        openAttention(record);
                      }}
                    >
                      <Icon name="bell" />
                      {t('settings.ingestion.followThis')}
                    </button>
                  </>
                )}
              </HoverPopover>
            </article>
          );
        })}
        {cursor && (
          <ScrollLoader
            busy={pageBusy}
            automatic={!pageError}
            onLoad={() => {
              if (loadingPage.current) return;
              loadingPage.current = true;
              setPageBusy(true);
              setPageError(false);
              void activity
                .events({ limit: 50, cursor })
                .then((page) => {
                  loadedMore.current = true;
                  setRecords((current) =>
                    [
                      ...new Map(
                        [...current, ...page.items].map((item) => [item.eventId, item]),
                      ).values(),
                    ].sort(compareEvents),
                  );
                  setCursor(page.nextCursor);
                })
                .catch((failure) => {
                  setPageError(true);
                  setError(errorText(failure));
                })
                .finally(() => {
                  loadingPage.current = false;
                  setPageBusy(false);
                });
            }}
          />
        )}
      </div>

      <OverlayPresence>
        {requestEventId && (
          <DecisionRequestDrawer
            eventId={requestEventId}
            load={activity.eventRequest}
            copyOriginal={copyRequest}
            onClose={() => setRequestEventId(undefined)}
          />
        )}
      </OverlayPresence>
      <OverlayPresence>
        {attentionEvent && (
          <Drawer
            title={t('settings.ingestion.followThis')}
            className="event-attention-drawer"
            onClose={() => !attentionBusy && setAttentionEvent(undefined)}
          >
            <form
              className="goal-editor"
              onSubmit={(event) => {
                event.preventDefault();
                void submitAttention();
              }}
            >
              <div className="event-attention-preview">
                <span className="event-meta">
                  {sourceName(attentionEvent)}　
                  {formatTime(attentionEvent.received.event.timestamp)}
                </span>
                <span className="event-heading">{eventContent(attentionEvent).title}</span>
                <span className="event-preview">{eventContent(attentionEvent).text}</span>
              </div>
              <UiSelect
                label={t('settings.ingestion.whichGoalShouldFollowThis')}
                placeholder={t('settings.ingestion.chooseGoal')}
                value={attentionGoalId}
                required
                disabled={attentionBusy || !!attentionSubmission.current}
                options={activeGoals.map((goal) => ({ value: goal.goalId, label: goal.title }))}
                onChange={setAttentionGoalId}
              />
              {activeGoals.length === 0 && <p>{t('settings.ingestion.noActiveGoalsCreateOne')}</p>}
              <label>
                {t('settings.ingestion.additionalNotesOptional')}
                <TextArea
                  variant="secondary"
                  fullWidth
                  rows={3}
                  placeholder={t('settings.ingestion.whatInformationShouldTheGoal')}
                  value={attentionNote}
                  disabled={attentionBusy || !!attentionSubmission.current}
                  onChange={(event) => setAttentionNote(event.target.value)}
                />
              </label>
              <p className="event-attention-hint">
                {t('settings.ingestion.hhUsesTheFullDecision')}
              </p>
              {attentionError && <FeedbackToast tone="danger">{attentionError}</FeedbackToast>}
              <div className="event-attention-actions">
                <button
                  className="pill primary"
                  type="submit"
                  disabled={
                    attentionBusy || !activeGoals.some((goal) => goal.goalId === attentionGoalId)
                  }
                >
                  {attentionBusy
                    ? t('settings.ingestion.sending')
                    : attentionSubmission.current
                      ? t('settings.ingestion.retrySending')
                      : t('settings.ingestion.confirmFollow')}
                </button>
                {attentionError && (
                  <button
                    className="pill"
                    type="button"
                    disabled={attentionBusy}
                    onClick={onOpenMain}
                  >
                    {t('settings.ingestion.openMainChat')}
                  </button>
                )}
              </div>
            </form>
          </Drawer>
        )}
      </OverlayPresence>
      <OverlayPresence>
        {selected && content && !requestEventId && !attentionEvent && (
          <Drawer
            title={t('settings.ingestion.activityDetails')}
            onClose={() => setSelected(undefined)}
          >
            {content.webhook
              ? content.heading && <h2>{content.heading}</h2>
              : typeof selected.received.event.body !== 'string' && <h2>{content.title}</h2>}
            <p>
              {sourceName(selected)}　{formatTime(selected.received.event.timestamp)}
            </p>
            {content.sender && <p>{content.sender}</p>}
            {content.webhook ? (
              <>
                {content.text && <p className="event-content">{content.text}</p>}
                <WebhookJson key={selected.eventId} record={selected} expanded={!content.text} />
              </>
            ) : typeof selected.received.event.body === 'string' ? (
              <MessageMarkdown text={selected.received.event.body} />
            ) : content.messages ? (
              <>
                <h3>{t('settings.ingestion.batchCount', { count: content.messages.length })}</h3>
                <ol className="event-messages">
                  {content.messages.map((message, index) => (
                    <li key={index}>
                      <div className="event-message-heading">
                        <strong>{message.sender || t('settings.ingestion.unknownSender')}</strong>
                        {message.sentAt && (
                          <time dateTime={message.sentAt}>{formatTime(message.sentAt)}</time>
                        )}
                      </div>
                      <p className="event-content">
                        {message.text || t('settings.ingestion.thisMessageHasNoBody')}
                      </p>
                    </li>
                  ))}
                </ol>
              </>
            ) : (
              <p className="event-content">
                {content.text || t('settings.ingestion.thisMessageHasNoBody')}
              </p>
            )}
            <h3>{t('settings.ingestion.eventHandoff')}</h3>
            <p>{stateLabel(selected)}</p>
            <button className="pill" onClick={onOpenProgress}>
              {t('settings.ingestion.viewTaskProgress')}
            </button>
            <button className="pill" onClick={() => openAttention(selected)}>
              {t('settings.ingestion.followThis')}
            </button>
            {selected.evaluation && (
              <button className="pill" onClick={() => setRequestEventId(selected.eventId)}>
                {t('settings.ingestion.originalRequest')}
              </button>
            )}
            {goalNamesError && (
              <FeedbackToast tone="danger">
                {t('settings.ingestion.couldNotLoadTheGoal')}
              </FeedbackToast>
            )}
            {selected.memoryDecision && (
              <div className="evidence">
                <strong>{t('settings.ingestion.userMemoryDecision')}</strong>
                <p>
                  {selected.memoryDecision.tag === 'record'
                    ? t('settings.ingestion.relevantToTheUserOr')
                    : t('settings.ingestion.noDistinctMemoryValueFound')}
                </p>
              </div>
            )}
            {selected.evaluation?.decisions.map((decision) => {
              const state =
                selected.handoffs?.find(
                  ({ target }) =>
                    target.type === decision.target.type && target.id === decision.target.id,
                )?.state ?? selected.delivery?.status;
              return (
                <div className="evidence" key={`${decision.target.type}:${decision.target.id}`}>
                  <strong>{targetName(decision.target.type, decision.target.id)}</strong>
                  <p>
                    {receiptNeedsReview
                      ? eventState(selected, decisionReady)
                      : decision.tag === 'do'
                        ? state === 'accepted' && !desktop?.verification
                          ? t('settings.ingestion.handedToSession')
                          : state === 'pending'
                            ? t('settings.ingestion.handoffUnconfirmed')
                            : t('settings.ingestion.waitingForHandoff')
                        : decision.tag === 'wait' && selected.expiredAt
                          ? t('settings.ingestion.waitExpired')
                          : decisionLabels[decision.tag]}
                  </p>
                </div>
              );
            })}
            {processingMode !== 'main' &&
              !selected.expiredAt &&
              selected.evaluation?.status === 'pending' && (
                <button
                  className="pill"
                  disabled={busy || !decisionReady}
                  onClick={() =>
                    void act(async () => setSelected(await activity.retry(selected.eventId)))
                  }
                >
                  {t('settings.ingestion.makeDecisionAgain')}
                </button>
              )}
            {selected.evaluation?.status === 'decided' &&
              selected.evaluation.decisions.some((decision) => decision.tag === 'do') &&
              selected.delivery?.status !== 'accepted' && (
                <button
                  className="pill"
                  disabled={busy || !deliveryReady || desktop?.verification || receiptNeedsReview}
                  onClick={() =>
                    void act(async () => setSelected(await activity.deliver(selected.eventId)))
                  }
                >
                  {t('settings.ingestion.scheduleAgain')}
                </button>
              )}
          </Drawer>
        )}
      </OverlayPresence>
    </section>
  );
}

function WebhookJson({ record, expanded }: { record: EventRecord; expanded: boolean }) {
  const [open, setOpen] = useState(expanded);
  const [copied, setCopied] = useState<boolean>();
  const json = open ? webhookJson(record.received.event.body, 2) : '';
  return (
    <div className="webhook-json">
      <div className="webhook-line">
        <button aria-expanded={open} onClick={() => setOpen(!open)}>
          <Icon name="chevron" />
          {t('webhook.raw')}
        </button>
        {open && (
          <IconButton
            className="webhook-end"
            icon={copied ? 'check' : 'copy'}
            label={t('webhook.copyJson')}
            onClick={() =>
              void copyRequest(json).then(
                () => setCopied(true),
                () => setCopied(false),
              )
            }
          />
        )}
      </div>
      {open &&
        (json.length > 16_384 ? (
          <pre className="request-original" tabIndex={0}>
            {json}
          </pre>
        ) : (
          <RequestOriginal body={json} />
        ))}
      {copied === false && (
        <FeedbackToast tone="danger">{t('desktop.decisionRequest.copyFailed')}</FeedbackToast>
      )}
    </div>
  );
}
