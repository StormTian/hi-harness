import { FeedbackToast } from '../../ui/result-toast.js';
import { desktopLanguage, t } from '../../i18n/locale.js';
import { LoadingLabel } from '../../ui/loading.js';
import { useEffect, useState } from 'react';
import type { DebugTrace } from '@hi-harness/observability';
import { client } from '../../host/chat-client.js';
import { isExecutionTrace, traceRows } from './runtime-trace-layout.js';
import './runtime-trace.css';

const duration = (ms: number) =>
  ms < 1000 ? `${ms.toFixed(1)} ms` : `${(ms / 1000).toFixed(2)} s`;

function TraceGroup({ trace, open = false }: { trace: DebugTrace; open?: boolean }) {
  const [ranked, setRanked] = useState(false);
  const rows = traceRows(trace);
  const firstText = trace.spans.find(
    (span) =>
      span.name === 'harness.dispatch.first_text' && span.attributes['hh.outcome'] === 'completed',
  );
  const firstTextEnd = firstText && firstText.startTime + firstText.duration;
  const firstTextStart = Math.min(trace.startTime, ...trace.spans.map((span) => span.startTime));
  const actionNames: Record<string, string> = {
    'conversation.queue.wait': t('desktop.trace.dequeue'),
    'conversation.prepare.authorize': t('desktop.trace.permission'),
    'conversation.prepare.read_request': t('desktop.trace.preparedRequest'),
    'conversation.prepare.history': t('desktop.trace.history'),
    'conversation.context.compile': t('desktop.trace.assembleContext'),
    'conversation.context.read_soul': t('desktop.trace.persona'),
    'conversation.context.prepare_workspace': t('desktop.trace.workspace'),
    'conversation.context.read_agent_memory': t('desktop.trace.agentMemory'),
    'conversation.context.read_user_memory': t('desktop.trace.userMemory'),
    'conversation.context.read_enabled_skills': t('desktop.trace.enabledSkills'),
    'conversation.context.render_skills': t('desktop.trace.skillPrompt'),

    'harness.native.session.create': t('desktop.trace.createSession'),
    'harness.native.session.resume': t('desktop.trace.resumeSession'),
    'harness.dispatch.accept': t('desktop.trace.adapter'),
    'harness.dispatch.first_text': t('desktop.trace.dispatchToText'),
  };
  const actions =
    firstTextEnd === undefined
      ? []
      : trace.spans
          .filter((span) => actionNames[span.name] && span.startTime < firstTextEnd)
          .sort((a, b) => a.startTime - b.startTime);

  if (ranked) rows.sort((a, b) => b.uncovered - a.uncovered);
  const hasMissingParent = rows.some(({ depth, span }) => depth === 0 && span.parentId);
  return (
    <details className="runtime-trace-group" open={open}>
      <summary>
        <span>
          {new Date(trace.startTime).toLocaleTimeString(desktopLanguage())} ·{' '}
          {trace.spans.find((span) => trace.roots.includes(span.spanId))?.name ?? 'Runtime'}
        </span>
        <span>
          {duration(trace.duration)} · {trace.spans.length} spans
        </span>
      </summary>
      <p className="runtime-trace-id">Trace ID · {trace.traceId}</p>
      {firstTextEnd !== undefined && (
        <section aria-label={t('desktop.trace.firstTextChain')}>
          <h3>
            {t('desktop.trace.firstTextTitle', {
              duration: duration(firstTextEnd - firstTextStart),
            })}
          </h3>
          <p className="runtime-trace-hint">{t('desktop.trace.firstTextBounds')}</p>
          <ol>
            {actions.map((span) => (
              <li key={span.spanId}>
                {actionNames[span.name]} · {duration(span.duration)}
                {span.attributes['hh.text.source'] && (
                  <span className="runtime-trace-hint">
                    {' '}
                    {t('desktop.trace.textSource') + ' '}
                    {span.attributes['hh.text.source']}
                  </span>
                )}
                <span className="runtime-trace-hint">
                  {' '}
                  {t('desktop.trace.actionStart') + ' '}
                  {duration(span.startTime - firstTextStart)}
                </span>
              </li>
            ))}
          </ol>
          <p className="runtime-trace-hint">{t('desktop.trace.codexWait')}</p>
        </section>
      )}
      {trace.spans.some((span) => span.name.startsWith('harness.native.codex.')) && (
        <section aria-label={t('desktop.trace.nativeRequest')}>
          <h3>{t('desktop.trace.nativeRequest')}</h3>
          <p className="runtime-trace-hint">{t('desktop.trace.nativeRequestHint')}</p>
          <ol>
            {trace.spans
              .filter((span) => span.name.startsWith('harness.native.codex.'))
              .sort((a, b) => a.startTime - b.startTime)
              .map((span) => (
                <li key={span.spanId}>
                  {String(
                    span.attributes['native.startup.phase'] ??
                      span.attributes['native.event.kind'] ??
                      span.attributes['native.event.name'],
                  )}
                  {' · '}
                  {duration(span.duration)}
                  {' · '}
                  {String(span.attributes['native.model'] ?? '')}
                  {t('desktop.trace.relativeStart') + ' '}
                  {duration(span.startTime - firstTextStart)}
                </li>
              ))}
          </ol>
        </section>
      )}
      <div className="runtime-trace-controls" role="group" aria-label={t('desktop.trace.view')}>
        <button type="button" aria-pressed={!ranked} onClick={() => setRanked(false)}>
          {t('desktop.trace.callTree')}
        </button>
        <button type="button" aria-pressed={ranked} onClick={() => setRanked(true)}>
          {t('desktop.trace.ranking')}
        </button>
      </div>
      <p className="runtime-trace-hint">{t('desktop.trace.uncoveredHint')}</p>
      {hasMissingParent && <p className="runtime-trace-hint">{t('desktop.trace.parentMissing')}</p>}
      <div className="runtime-trace-scroll">
        <table className="runtime-trace-table">
          <thead>
            <tr>
              <th scope="col">{t('desktop.trace.call')}</th>
              <th scope="col">{t('desktop.trace.totalDuration')}</th>
              <th scope="col">{t('desktop.trace.uncovered')}</th>
              <th scope="col">
                {t('desktop.trace.timeline', { duration: duration(trace.duration) })}
              </th>
            </tr>
          </thead>
          <tbody>
            {rows.map(({ span, depth, left, width, uncovered }) => {
              const toolName = span.attributes['hh.tool.name'];
              const name = toolName ? `${span.name} · ${toolName}` : span.name;
              const info = [
                name,
                t('desktop.trace.durationInfo', {
                  duration: String(duration(span.duration)),
                  status: String(span.status === 2 ? ' ' + t('desktop.trace.errorSuffix') : ''),
                }),
                t('desktop.trace.relativeStartInfo', {
                  duration: String(duration(span.startTime - trace.startTime)),
                }),
                `span: ${span.spanId}`,
                ...Object.entries(span.attributes).map(([key, value]) => `${key}: ${value}`),
              ].join('\n');
              return (
                <tr
                  key={span.spanId}
                  className={span.status === 2 ? 'runtime-trace-error' : ''}
                  data-ui-tooltip={info}
                  tabIndex={0}
                  aria-label={info}
                >
                  <td>
                    <span
                      className="runtime-trace-name"
                      style={{ paddingLeft: ranked ? 0 : depth * 16 }}
                    >
                      {span.status === 2 && <span>{t('desktop.trace.errorPrefix') + ' '}</span>}
                      {name}
                    </span>
                  </td>
                  <td className="runtime-trace-duration">{duration(span.duration)}</td>
                  <td className="runtime-trace-duration">{duration(uncovered)}</td>
                  <td>
                    <div className="runtime-trace-track">
                      <span
                        className="runtime-trace-bar"
                        style={{ marginLeft: `${left}%`, width: `${width}%` }}
                      />
                    </div>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </details>
  );
}

export function RuntimeTracePanel() {
  const [traces, setTraces] = useState<DebugTrace[]>();
  const [error, setError] = useState(false);
  useEffect(() => {
    let stopped = false;
    let timer: ReturnType<typeof setTimeout>;
    async function poll() {
      try {
        const result = (await client.listDebugTraces()) as DebugTrace[];
        if (!stopped) {
          setTraces(result);
          setError(false);
        }
      } catch {
        if (!stopped) setError(true);
      } finally {
        if (!stopped) timer = setTimeout(() => void poll(), 1500);
      }
    }
    void poll();
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }, []);
  const executions = traces?.filter(isExecutionTrace) ?? [];
  const other = traces?.filter((trace) => !isExecutionTrace(trace)) ?? [];
  return (
    <div className="developer-traces">
      <p className="runtime-trace-hint">{t('desktop.trace.refreshHint')}</p>
      {error && <FeedbackToast tone="danger">{t('desktop.trace.retrying')}</FeedbackToast>}
      {!traces && !error && (
        <p role="status">
          <LoadingLabel>{t('desktop.trace.loading')}</LoadingLabel>
        </p>
      )}
      {traces && executions.length === 0 && <p role="status">{t('desktop.trace.empty')}</p>}
      {executions.map((trace, index) => (
        <TraceGroup key={trace.traceId} trace={trace} open={index === 0} />
      ))}
      {other.length > 0 && (
        <details className="runtime-trace-group">
          <summary>{t('desktop.trace.other', { count: other.length })}</summary>
          {other.map((trace) => (
            <TraceGroup key={trace.traceId} trace={trace} />
          ))}
        </details>
      )}
    </div>
  );
}
