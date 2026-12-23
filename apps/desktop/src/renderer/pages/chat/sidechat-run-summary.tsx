import { useEffect, useMemo, useRef, useState } from 'react';
import type {
  ChatSnapshot,
  ConversationRun,
  ConversationRunSummary,
  SidechatSummary,
} from '@hi-harness/contracts';
import { t } from '../../i18n/locale.js';
import {
  buildRunSteps,
  recordedRunSteps,
  displayCommand,
  runDuration,
  summarizeSteps,
} from './sidechat-run-steps.js';
import { runToolLabel } from './run-progress.js';
import { Icon } from '../../ui/components.js';
import { LoadingSpinner } from '../../ui/loading.js';

const stepIcons = {
  command: 'terminal',
  read: 'file',
  edit: 'edit',
  search: 'search',
  web: 'globe',
  other: 'wrench',
} as const;

function RunHeading({
  run,
  running,
}: {
  run: Pick<ConversationRunSummary, 'startedAt' | 'endedAt' | 'status'>;
  running: boolean;
}) {
  const start = Date.parse(run.startedAt);
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!running || !Number.isFinite(start)) return;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [running, start]);
  const elapsed = ((running ? now : Date.parse(run.endedAt ?? '')) - start) / 1000;
  const status =
    run.status === 'failed'
      ? t('desktop.chat.failed')
      : run.status === 'cancelled'
        ? t('desktop.graph.cancelled')
        : '';
  if (!Number.isFinite(elapsed) || elapsed < 0)
    return (
      status || (running ? t('desktop.chat.running') : t('desktop.sidechats.executionDetails'))
    );
  const duration = runDuration(elapsed);
  if (running) return t('desktop.sidechats.workingFor', { duration });
  const worked = t('desktop.sidechats.worked', { duration });
  return status ? worked + ' · ' + status : worked;
}

function Thinking({ waiting }: { waiting?: string | undefined }) {
  return (
    <div className="sidechat-t3-worked-step" role="status">
      <LoadingSpinner />
      <span className="processing-text">{waiting ?? t('desktop.sidechats.thinking')}</span>
    </div>
  );
}

export function PendingSidechatRun({ startedAt }: { startedAt: string }) {
  return (
    <div className="sidechat-t3-worked">
      <div className="sidechat-t3-working">
        <span className="processing-text">
          <RunHeading run={{ startedAt, status: 'starting' }} running />
        </span>
      </div>
      <div className="sidechat-t3-worked-steps">
        <Thinking />
      </div>
    </div>
  );
}

export function ManagedSidechatRunSummary({
  events,
  run,
  replies,
  waiting,
  conversationId,
  loadRun,
}: {
  events: ChatSnapshot['events'] | undefined;
  run: ConversationRunSummary;
  replies: readonly string[] | undefined;
  waiting: string | undefined;
  conversationId: string;
  loadRun(conversationId: string, runId: string): Promise<ConversationRun>;
}) {
  const snapshot = useMemo(
    () => buildRunSteps(events, run.runId, replies),
    [events, run.runId, replies],
  );
  const running = !run.endedAt && ['starting', 'running', 'awaiting_approval'].includes(run.status);
  const container = useRef<HTMLDivElement>(null);
  const [detail, setDetail] = useState<ReturnType<typeof recordedRunSteps> | null>();
  const missing = !running && snapshot.steps.length < run.toolCalls;
  useEffect(() => {
    if (!missing || detail !== undefined) return;
    let closed = false;
    const observer = new IntersectionObserver((entries) => {
      if (closed || !entries.some((entry) => entry.isIntersecting)) return;
      observer.disconnect();
      loadRun(conversationId, run.runId).then(
        (result) => {
          if (!closed) setDetail(recordedRunSteps(result.messages));
        },
        () => {
          if (!closed) setDetail(null);
        },
      );
    });
    observer.observe(container.current!);
    return () => {
      closed = true;
      observer.disconnect();
    };
  }, [missing, detail, conversationId, run.runId, loadRun]);
  const { rows, steps, thinking } = (missing && detail) || snapshot;
  const summary = summarizeSteps(steps);
  const errorCount = Math.max(
    run.failedToolCalls,
    steps.filter((s) => s.warning !== undefined).length,
  );
  const [open, setOpen] = useState<boolean>();
  const expanded = running || (open ?? run.status === 'failed');
  const heading = <RunHeading run={run} running={running} />;

  return (
    <div className="sidechat-t3-worked" ref={container}>
      {running ? (
        <div className="sidechat-t3-working">
          <span className="processing-text">{heading}</span>
        </div>
      ) : (
        <>
          <button
            type="button"
            className="sidechat-t3-worked-toggle"
            aria-expanded={expanded}
            onClick={() => setOpen(!expanded)}
          >
            <span>{heading}</span>
            {errorCount > 0 && (
              <span className="sidechat-t3-failures">
                {t('desktop.sidechats.errors', { count: errorCount })}
              </span>
            )}
            <Icon name="chevron" />
          </button>
          {summary && <div className="sidechat-t3-summary">{summary}</div>}
        </>
      )}
      {expanded && (
        <div className="sidechat-t3-worked-steps">
          {rows.map((row) =>
            row.kind === 'text' ? (
              <p key={row.id}>{row.text}</p>
            ) : (
              <RunStepRow key={row.id} step={row} running={running} />
            ),
          )}
          {running && (waiting || thinking) && <Thinking waiting={waiting} />}
          {missing && detail === null && (
            <span role="status">{t('desktop.chat.traceUnavailable')}</span>
          )}
        </div>
      )}
    </div>
  );
}

function RunStepRow({
  step,
  running,
}: {
  step: ReturnType<typeof buildRunSteps>['steps'][number];
  running: boolean;
}) {
  const [open, setOpen] = useState(false);
  const { name, kind, input, output, warning } = step;
  const hasDetails = Boolean(input || output);
  const label = runToolLabel(name, input);
  const command = warning === undefined && kind === 'command' ? displayCommand(input) : '';
  return (
    <>
      <button
        type="button"
        className={`sidechat-t3-worked-step${warning !== undefined ? ' is-error' : ''}`}
        disabled={!hasDetails}
        aria-expanded={hasDetails ? open : undefined}
        onClick={() => setOpen(!open)}
      >
        {warning !== undefined ? (
          <svg
            viewBox="0 0 16 16"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.5"
            aria-hidden="true"
          >
            <circle cx="8" cy="8" r="6.5" />
            <path d="M8 4v5m0 1.5V12" />
          </svg>
        ) : (
          <Icon name={stepIcons[kind]} />
        )}
        <span
          className={`${command ? 'sidechat-t3-worked-step-arg' : 'sidechat-t3-worked-step-name'}${running && step.pending ? ' processing-text' : ''}`}
        >
          {warning !== undefined
            ? warning || t('desktop.chat.failedAction', { action: label })
            : command || label}
        </span>
      </button>
      {open && input && (
        <pre tabIndex={0} aria-label={t('desktop.developerTools.input')}>
          {input}
        </pre>
      )}
      {open && output && (
        <pre tabIndex={0} aria-label={t('desktop.developerTools.output')}>
          {output}
        </pre>
      )}
    </>
  );
}

export function SidechatDrilldownLinks({
  text,
  sidechats,
  onOpen,
}: {
  text: string;
  sidechats: readonly SidechatSummary[];
  onOpen(conversationId: string): Promise<ChatSnapshot | void>;
}) {
  const [openingId, setOpeningId] = useState<string | null>(null);
  if (!text || !sidechats.length) return null;
  const titleCounts = new Map<string, number>();
  for (const session of sidechats) {
    const title = session.title.trim();
    titleCounts.set(title, (titleCounts.get(title) ?? 0) + 1);
  }
  const matched = sidechats.filter((s) => {
    const title = s.title.trim();
    return (
      text.includes(s.conversationId) ||
      (title.length >= 2 && titleCounts.get(title) === 1 && text.includes(title))
    );
  });
  if (!matched.length) return null;

  return (
    <div className="message-reference-chips">
      {matched.slice(0, 4).map((s) => {
        const harness = s.sourceLabel ?? s.runtimeKind ?? '';
        return (
          <button
            key={s.conversationId}
            type="button"
            className="chat-reference-chip main-sidechat-index-chip"
            disabled={openingId === s.conversationId}
            onClick={async () => {
              setOpeningId(s.conversationId);
              try {
                await onOpen(s.conversationId);
              } finally {
                setOpeningId(null);
              }
            }}
          >
            {s.status === 'running' && (
              <span className="sidechat-status-dot is-running" aria-hidden="true" />
            )}
            <span className="chat-reference-title">{s.title}</span>
            {harness && <span className="chat-reference-source">{harness}</span>}
            {s.autoSettled && (
              <span className="chat-reference-source">{t('desktop.sidechats.settled')}</span>
            )}
            <Icon name="chevron" />
          </button>
        );
      })}
    </div>
  );
}
