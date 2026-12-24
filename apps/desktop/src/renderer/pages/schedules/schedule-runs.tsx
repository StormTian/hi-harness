import { useEffect, useRef, useState } from 'react';
import type { Schedule, GoalScheduleRun } from '@hi-harness/contracts';
import { desktopLanguage, t } from '../../i18n/locale.js';
import { failureMessages } from '../../i18n/runtime-failures.js';
import { Icon } from '../../ui/components.js';
import { ScrollLoader } from '../../ui/scroll-loader.js';
import { defaultScheduleLabel, runInstruction, scheduleRunDuration } from './schedule-status.js';
import { client } from '../../host/chat-client.js';
import { LoadingLabel } from '../../ui/loading.js';
import './schedule-runs.css';

function RunDetails({ run, started }: { run: GoalScheduleRun; started: string | undefined }) {
  const duration =
    run.startedAt && run.endedAt
      ? scheduleRunDuration(Date.parse(run.endedAt) - Date.parse(run.startedAt), desktopLanguage())
      : undefined;
  const instruction = run.input && runInstruction(run.input, run.plannedAt);
  const label = instruction && defaultScheduleLabel(instruction);
  return (
    <div className="schedule-run-body">
      {started && (
        <dl>
          <div>
            <dt>{t('settings.scheduleRuns.started')}</dt>
            <dd>
              <time dateTime={run.startedAt}>{started}</time>
            </dd>
          </div>
          {duration && (
            <div>
              <dt>{t('settings.scheduleRuns.elapsed')}</dt>
              <dd>{duration}</dd>
            </div>
          )}
        </dl>
      )}
      {run.failureReason && (
        <p className="schedule-run-error">
          {Object.hasOwn(failureMessages, run.failureReason)
            ? t(failureMessages[run.failureReason])
            : run.failureReason}
        </p>
      )}
      {run.input && (
        <>
          {instruction && (
            <p className="schedule-run-instruction">{label ? t(label) : instruction}</p>
          )}
          <details className="schedule-run-input">
            <summary>
              {t('settings.scheduleRuns.input')}
              <Icon name="chevron" />
            </summary>
            <pre>{run.input}</pre>
          </details>
        </>
      )}
    </div>
  );
}

function ScheduleRunRow({
  run,
  planned,
  started,
}: {
  run: GoalScheduleRun;
  planned: string;
  started: string | undefined;
}) {
  const [open, setOpen] = useState(false);
  const hasDetail = !!(started || run.input || run.failureReason);
  const heading = (
    <>
      <time dateTime={run.plannedAt}>{planned}</time>
      <span data-state={run.state}>{t(`settings.scheduleRuns.${run.state}`)}</span>
      {hasDetail && <Icon name="chevron" />}
    </>
  );
  if (!hasDetail) return <div className="schedule-run-heading">{heading}</div>;
  return (
    <details className="schedule-run" onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary className="schedule-run-heading">{heading}</summary>
      {open && <RunDetails run={run} started={started} />}
    </details>
  );
}

export function ScheduleRuns({
  active = true,
  schedule,
  formatTime,
}: {
  active?: boolean;
  schedule: Schedule;
  formatTime(value: string, zone: string): string;
}) {
  type Cursor = string | undefined;
  const pages = useRef(new Map<Cursor, Map<string, GoalScheduleRun>>());
  const [runs, setRuns] = useState<readonly GoalScheduleRun[]>([]);
  const [next, setNext] = useState<string>();
  const [request, setRequest] = useState<{ cursor?: string | undefined }>({});
  const [state, setState] = useState<'loading' | 'ready' | 'error'>('loading');
  const last = schedule.lastFiredAt;
  const head = useRef<{ last: typeof last }>(undefined);
  useEffect(() => {
    if (!active) {
      head.current = undefined;
      return;
    }
    let live = true;
    let timer: ReturnType<typeof setTimeout>;
    const loaded = pages.current;
    async function refresh(cursors: Cursor[]) {
      try {
        for (const cursor of cursors) {
          const page = await client.goalScheduleRuns(schedule.scheduleId, cursor);
          if (!live) return;
          if (cursor && page.nextCursor === cursor) throw new Error('Run cursor did not advance');
          if (!cursor) head.current = { last };
          const records = loaded.get(cursor) ?? new Map<string, GoalScheduleRun>();
          for (const run of page.items) records.set(run.plannedAt, run);
          loaded.set(cursor, records);
          if (cursor === request.cursor) setNext(page.nextCursor);
        }
        const merged = new Map<string, GoalScheduleRun>();
        const pending: Cursor[] = [];
        for (const [cursor, records] of loaded) {
          for (const run of records.values()) merged.set(run.plannedAt, run);
          if (
            [...records.values()].some((run) =>
              ['queued', 'running', 'awaiting_approval'].includes(run.state),
            )
          )
            pending.push(cursor);
        }
        setRuns([...merged.values()].sort((a, b) => b.plannedAt.localeCompare(a.plannedAt)));
        setState('ready');
        if (pending.length) timer = setTimeout(() => void refresh(pending), 5000);
      } catch {
        if (live) {
          head.current = undefined;
          setState('error');
        }
      }
    }
    setState('loading');
    const cursors = [request.cursor];
    if (request.cursor && (!head.current || head.current.last !== last)) cursors.unshift(undefined);
    void refresh(cursors);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [active, schedule.scheduleId, last, request]);
  return (
    <section className="schedule-detail-section schedule-runs">
      <h4>{t('settings.scheduleRuns.runs')}</h4>
      {state === 'ready' && !runs.length && !last && <p>{t('settings.scheduleRuns.emptyRuns')}</p>}
      {state === 'ready' &&
        last &&
        (!runs[0] || Date.parse(last) > Date.parse(runs[0].plannedAt)) && (
          <p>
            {formatTime(last, schedule.timezone)} · {t('settings.scheduleRuns.unconfirmed')}
          </p>
        )}
      {runs.map((run) => (
        <ScheduleRunRow
          key={run.plannedAt}
          run={run}
          planned={formatTime(run.plannedAt, schedule.timezone)}
          started={run.startedAt && formatTime(run.startedAt, schedule.timezone)}
        />
      ))}
      {state === 'loading' ? (
        <LoadingLabel>{t('desktop.action.loading')}</LoadingLabel>
      ) : state === 'error' ? (
        <div role="alert">
          {t('settings.scheduleRuns.runsUnavailable')}{' '}
          <button className="pill" onClick={() => setRequest({ ...request })}>
            {t('settings.schedules.retry')}
          </button>
        </div>
      ) : (
        active &&
        next && (
          <ScrollLoader
            continuous
            onLoad={() => {
              setState('loading');
              setRequest({ cursor: next });
            }}
          />
        )
      )}
    </section>
  );
}
