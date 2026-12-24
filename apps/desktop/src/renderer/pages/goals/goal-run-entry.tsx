import { useState } from 'react';
import type { ConversationRunSummary } from '@hi-harness/contracts';
import { t } from '../../i18n/locale.js';
import { Icon } from '../../ui/components.js';
import { formatDayDividerLabel, formatUpdateClock } from './goal-updates.js';

export function GoalRunEntry({
  run,
  title,
  source,
  status,
  tone,
  reply,
  onDetails,
}: {
  run: ConversationRunSummary;
  title: string;
  source: string;
  status: string;
  tone: string;
  reply: string | undefined;
  onDetails: () => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const seconds = run.endedAt
    ? Math.round((Date.parse(run.endedAt) - Date.parse(run.startedAt)) / 1000)
    : 0;
  return (
    <section className="goal-run-entry">
      <button
        type="button"
        className="goal-run-heading"
        aria-expanded={expanded}
        onClick={() => setExpanded(!expanded)}
      >
        <span className="goal-run-origin">
          <Icon name={run.trigger.kind === 'human' ? 'chat' : 'clock'} />
          {source}
          <time dateTime={run.startedAt}>
            {formatDayDividerLabel(new Date(run.startedAt))} {formatUpdateClock(run.startedAt)}
          </time>
          <span className={'run-item-status ' + tone}>{status}</span>
        </span>
        <strong>{title}</strong>
        <Icon name="chevron" />
        {!expanded && reply && <span className="goal-run-preview">{reply}</span>}
      </button>
      {expanded && (
        <div className="goal-run-output">
          <h4>
            {t('desktop.goal.runResult')}
            {seconds > 0 && (
              <span>{t('settings.scheduleRuns.duration', { seconds: String(seconds) })}</span>
            )}
          </h4>
          <p>{reply || t('desktop.goal.noRunReply')}</p>
          <button type="button" aria-haspopup="dialog" onClick={onDetails}>
            {t('desktop.chat.runDetails')}
          </button>
        </div>
      )}
    </section>
  );
}
