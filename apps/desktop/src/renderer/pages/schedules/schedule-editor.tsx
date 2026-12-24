import { defaultScheduleLabel } from './schedule-status.js';
import './schedule-editor.css';
import { useState, useRef, useEffect } from 'react';
import type { Schedule } from '@hi-harness/contracts';
import { TextArea } from '@heroui/react/textarea';
import { CalendarEditor, timing } from './schedule-calendar.js';
import { UiSwitch } from '../../ui/ui-switch.js';
import { LoadingLabel } from '../../ui/loading.js';
import { t, desktopLanguage } from '../../i18n/locale.js';
import { client } from '../../host/chat-client.js';
import { scheduleForm, scheduleRule, type ScheduleForm } from './schedule-form.js';

type Failure = 'changed' | 'invalid' | 'unknown';
function failure(error: unknown): Failure {
  const code = error instanceof Error ? error.message : '';
  return code === 'conflict' ? 'changed' : code === 'invalid_request' ? 'invalid' : 'unknown';
}
function usePreview(schedule: Schedule, rule: Schedule['rule'] | undefined, timezone: string) {
  const [retry, refresh] = useState(0);
  const [result, setResult] = useState<{ key: string; upcoming?: string[]; error?: Failure }>();
  const key = rule ? JSON.stringify({ rule, timezone }) : '';
  const { scheduleId, version } = schedule;
  useEffect(() => {
    if (!key) return;
    let active = true;
    const timer = setTimeout(() => {
      void client.previewGoalSchedule(scheduleId, version, JSON.parse(key)).then(
        ({ upcoming }) => {
          if (active) setResult({ key, upcoming });
        },
        (error) => {
          if (active) setResult({ key, error: failure(error) });
        },
      );
    }, 160);
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [scheduleId, version, key, retry]);
  return {
    ...(result?.key === key ? result : undefined),
    retry: () => {
      setResult(undefined);
      refresh((n) => n + 1);
    },
  };
}

function formatTrigger(iso: string, form: ScheduleForm) {
  const seconds =
    (form.frequency === 'interval' && (Number(form.amount) * form.unit) % 60 !== 0) ||
    (form.frequency === 'custom' &&
      (form.expression.includes('@secondly') ||
        form.expression.split('\n').some((line) => line.trim().split(/\s+/).length === 6))) ||
    new Date(iso).getSeconds() !== 0;
  return new Intl.DateTimeFormat(desktopLanguage(), {
    timeZone: form.timezone,
    month: 'short',
    day: 'numeric',
    weekday: 'short',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
    ...(seconds ? { second: '2-digit' } : {}),
  }).format(new Date(iso));
}

interface ScheduleDraft {
  schedule: Schedule;
  enabled: boolean;
  form: ScheduleForm;
  replacement?: string;
  showInstruction: boolean;
}
export type ScheduleDrafts = Map<string, ScheduleDraft>;

export function ScheduleEditor({
  drafts,
  inline,
  schedule,
  onSaved,
  onCancel,
}: {
  drafts: ScheduleDrafts | undefined;
  inline: boolean;
  schedule: Schedule;
  onSaved(next: Schedule, warning: boolean): void;
  onCancel(): void;
}) {
  const defaultLabel = defaultScheduleLabel(schedule.instruction);
  const [draft, setDraft] = useState<ScheduleDraft>(
    () =>
      drafts?.get(schedule.scheduleId) ?? {
        schedule,
        enabled: schedule.state === 'active',
        form: scheduleForm(schedule),
        showInstruction: !inline || !defaultLabel,
      },
  );
  const { form, enabled, replacement, showInstruction } = draft;
  const instruction = replacement ?? schedule.instruction;
  function update(patch: Partial<ScheduleDraft>) {
    const next = { ...draft, ...patch };
    setDraft(next);
    drafts?.set(schedule.scheduleId, next);
  }
  const [busy, setBusy] = useState(false);
  const saving = useRef(false);
  const [error, setError] = useState<Failure>();
  const state = enabled ? 'active' : 'paused';
  const rule = scheduleRule(schedule, form);
  const ruleChanged = JSON.stringify(schedule.rule) !== JSON.stringify(rule);
  const textChanged =
    replacement !== undefined && instruction.trim() !== schedule.instruction.trim();
  const zoneChanged = form.timezone !== schedule.timezone;
  const preview = usePreview(schedule, rule, form.timezone);
  const changed = textChanged || ruleChanged || zoneChanged || state !== schedule.state;
  function validationMessage() {
    const issue = error ?? preview.error;
    if (issue === 'changed') return t('settings.scheduleEdit.changed');
    if (error === 'unknown') return t('settings.scheduleEdit.unconfirmed');
    if (preview.error === 'unknown') return t('settings.scheduleEdit.failed');
    if (!instruction.trim()) return t('settings.scheduleEdit.missingContent');
    if (
      (form.frequency === 'weekly' && !form.days.length) ||
      (form.frequency === 'monthly' && !form.dates.length)
    )
      return t('settings.scheduleEdit.missingDay');
    if (
      !rule &&
      ['daily', 'weekdays', 'weekly', 'monthly'].includes(form.frequency) &&
      new Set(form.times).size !== form.times.length
    )
      return t('settings.scheduleEdit.duplicate');
    if (!rule || issue === 'invalid' || (enabled && preview.upcoming?.length === 0))
      return t(
        form.frequency === 'custom'
          ? 'settings.scheduleEdit.invalidCron'
          : 'settings.scheduleEdit.invalid',
      );
    return undefined;
  }
  const message = validationMessage();
  const invalid = !!message || !preview.upcoming;
  function change(patch: Partial<ScheduleForm>) {
    if (error === 'invalid') setError(undefined);
    update({ form: { ...form, ...patch } });
  }
  async function save() {
    if (!rule || invalid || saving.current || !changed) return;
    setBusy(true);
    saving.current = true;
    setError(undefined);
    try {
      const next = await client.editGoalSchedule(schedule.scheduleId, schedule.version, {
        ...(zoneChanged ? { timezone: form.timezone } : {}),
        ...(ruleChanged ? { rule } : {}),
        ...(textChanged ? { instruction: instruction.trim() } : {}),
        ...(state !== schedule.state ? { state } : {}),
      });
      onSaved(next, !!(next.notificationUnconfirmed?.length || next.notificationWarnings?.length));
    } catch (e) {
      setError(failure(e));
    } finally {
      setBusy(false);
      saving.current = false;
    }
  }
  return (
    <form
      className="schedule-editor calendar-form"
      onSubmit={(event) => {
        event.preventDefault();
        void save();
      }}
    >
      <div className="schedule-editor-state">
        {inline && <h3>{t('settings.scheduleEdit.edit')}</h3>}
        <UiSwitch
          aria-label={t('settings.scheduleEdit.enabled')}
          checked={enabled}
          disabled={busy}
          size="sm"
          onClick={() => update({ enabled: !enabled })}
        >
          {inline
            ? t(enabled ? 'settings.schedules.enabled' : 'settings.schedules.paused')
            : t('settings.scheduleEdit.enabled')}
        </UiSwitch>
      </div>
      <fieldset className="calendar-body" disabled={busy}>
        {!showInstruction && defaultLabel ? (
          <div className="calendar-instruction">
            {t(defaultLabel)}{' '}
            <button
              type="button"
              className="account-link"
              onClick={() => update({ showInstruction: true })}
            >
              {t('settings.scheduleEdit.editContent')}
            </button>
          </div>
        ) : (
          <label className="calendar-instruction">
            <span>
              {t(inline ? 'settings.scheduleEdit.content' : 'settings.refinement.instructions')}
            </span>
            {defaultLabel && <small>{t(defaultLabel)}</small>}
            <TextArea
              autoFocus={inline && !!defaultLabel}
              rows={defaultLabel ? 5 : 2}
              fullWidth
              value={instruction}
              maxLength={32000}
              onChange={(event) => update({ replacement: event.target.value })}
            />
          </label>
        )}
        <CalendarEditor data={form} change={change} />
      </fieldset>
      <div className="calendar-preview" aria-live="polite">
        {message ? (
          <p role="alert">
            {message}
            {preview.error === 'unknown' && !error && (
              <button type="button" onClick={preview.retry}>
                {t('settings.scheduleEdit.retry')}
              </button>
            )}
          </p>
        ) : !enabled ? (
          <strong>{t('settings.scheduleEdit.paused')}</strong>
        ) : (
          <>
            <strong>{timing(form)}</strong>
            <div>
              <span>{t('settings.scheduleEdit.next')}</span>
              <div>
                {preview.upcoming
                  ? preview.upcoming.map((iso) => (
                      <time key={iso} dateTime={iso}>
                        {formatTrigger(iso, form)}
                      </time>
                    ))
                  : t('desktop.action.loading')}
              </div>
            </div>
          </>
        )}
      </div>
      <div className="detail-actions">
        <button className="pill" type="button" disabled={busy} onClick={onCancel}>
          {t('desktop.action.cancel')}
        </button>
        <button type="submit" className="pill primary" disabled={busy || !changed || invalid}>
          {busy ? (
            <LoadingLabel>{t('desktop.task.submitting')}</LoadingLabel>
          ) : (
            t('desktop.action.save')
          )}
        </button>
      </div>
    </form>
  );
}
