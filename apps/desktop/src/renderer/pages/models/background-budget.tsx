import { FeedbackToast } from '../../ui/result-toast.js';
import { desktopIdentity } from '../../host/account-client.js';
import { IconButton } from '../../ui/components.js';
import { useEffect, useRef, useState, type Key } from 'react';
import { ListBox } from '@heroui/react/list-box';
import { I18nProvider } from '@heroui/react/rac';
import { Select } from '@heroui/react/select';
import {
  backgroundBudgetLimits,
  type BackgroundBudgetSnapshot,
  type BackgroundBudgetUpdate,
  type BackgroundPause,
} from '@hi-harness/contracts';
import { client } from '../../host/chat-client.js';
import { desktopLanguage, t } from '../../i18n/locale.js';
import { SettingsFormRow } from '../settings/settings-form-row.js';
import { SettingsTimeSelect } from '../settings/settings-time-select.js';
import { UiSwitch } from '../../ui/ui-switch.js';

function formatBudgetReset(cycleEnd: string, timezone: string, compact = false) {
  const date = new Date(cycleEnd);
  const format = (timeZone: string) =>
    date.toLocaleString(desktopLanguage(), {
      timeZone,
      hourCycle: 'h23',
      ...(compact && { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }),
    });
  try {
    return { reset: format(timezone), timezone };
  } catch {
    return { reset: format('UTC'), timezone: 'UTC' };
  }
}

export function BackgroundBudgetNotice({
  onOpen,
  pause,
}: {
  onOpen?: () => void;
  pause: BackgroundPause;
}) {
  if (pause.reason === 'background_paused_by_user')
    return (
      <p className="background-budget-notice" role="status">
        {t('budget.userPaused')}{' '}
        <a href="#background-budget" onClick={onOpen}>
          {t('budget.resume')}
        </a>
      </p>
    );
  if (pause.reason !== 'background_budget_exhausted')
    return <FeedbackToast tone="danger">{t('budget.unavailable')}</FeedbackToast>;
  const budget = pause.budget;
  return (
    <p className="background-budget-notice" role="status">
      {t('budget.paused')}{' '}
      {budget &&
        t('budget.pauseDetails', {
          used: budget.usedTokens.toLocaleString(desktopLanguage()),
          limit: budget.limit.toLocaleString(desktopLanguage()),
          ...formatBudgetReset(budget.cycleEnd, budget.timezone),
        })}{' '}
      <a href="#background-budget" onClick={onOpen}>
        {t('budget.open')}
      </a>
    </p>
  );
}

// Returning to this page must observe any edit the previous instance already started.
let pendingWrite:
  | { identity: string | null; request: Promise<BackgroundBudgetSnapshot> }
  | undefined;

function writeBudget(save: typeof client.saveBackgroundBudget, change: BackgroundBudgetUpdate) {
  const identity = desktopIdentity();
  const write = async () => {
    if (desktopIdentity() !== identity) throw new Error('identity_changed');
    return save(change);
  };
  const request =
    pendingWrite?.identity === identity ? pendingWrite.request.then(write, write) : write();
  pendingWrite = { identity, request };
  const clear = () => {
    if (pendingWrite?.request === request) pendingWrite = undefined;
  };
  void request.then(clear, clear);
  return request;
}

export function BackgroundBudgetCard({
  load = client.backgroundBudget,
  save = client.saveBackgroundBudget,
}: {
  load?: typeof client.backgroundBudget;
  save?: typeof client.saveBackgroundBudget;
}) {
  const [snapshot, setSnapshot] = useState<BackgroundBudgetSnapshot>();
  const [draftLimit, setDraftLimit] = useState<string>();
  const [pendingSwitch, setPendingSwitch] =
    useState<Pick<BackgroundBudgetUpdate, 'remindersEnabled' | 'paused'>>();
  const [draftResetTime, setDraftResetTime] = useState<string>();
  const [error, setError] = useState<'' | 'load' | 'save' | 'switch'>('');
  const [saved, setSaved] = useState(false);
  const [saving, setSaving] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const [limitPortal, setLimitPortal] = useState<HTMLDialogElement>();
  const limitTrigger = useRef<HTMLButtonElement>(null);
  const generation = useRef(0);
  const savingRef = useRef(false);
  useEffect(() => {
    let closed = false;
    async function read() {
      if (savingRef.current) return;
      const request = ++generation.current;
      if (pendingWrite?.identity === desktopIdentity())
        await Promise.allSettled([pendingWrite.request]);
      if (closed || request !== generation.current) return;
      try {
        const value = await load();
        if (!closed && request === generation.current) {
          setSnapshot(value);
          setError((current) => (current === 'load' ? '' : current));
        }
      } catch {
        if (!closed && request === generation.current) setError('load');
      }
    }
    void read();
    const timer = setInterval(() => void read(), 30_000);
    return () => {
      closed = true;
      clearInterval(timer);
      generation.current++;
    };
  }, [load, refresh]);
  const limit =
    draftLimit ?? (snapshot?.limit === null ? 'unlimited' : String(snapshot?.limit ?? 100_000_000));
  const limitChanged =
    snapshot && limit !== (snapshot.limit === null ? 'unlimited' : String(snapshot.limit));
  const resetTime = draftResetTime ?? snapshot?.resetTime ?? '08:00';
  const resetTimeChanged = snapshot && resetTime !== snapshot.resetTime;
  const changed = limitChanged || resetTimeChanged;
  const language = desktopLanguage();
  const budgetReset = snapshot && formatBudgetReset(snapshot.cycleEnd, snapshot.timezone, true);
  const format = (value: number | null) => (value === null ? '—' : value.toLocaleString(language));
  const compactTokens = new Intl.NumberFormat(language, { notation: 'compact' });
  const formatLimit = (value: number) =>
    t('budget.tokenAmount', {
      amount: compactTokens
        .formatToParts(value)
        .map(({ type, value: part }) =>
          language === 'zh-CN' && type === 'compact' ? ' ' + part : part,
        )
        .join(''),
    });
  const percentage = new Intl.NumberFormat(language, {
    style: 'percent',
    maximumFractionDigits: 1,
  });
  const ratio = snapshot?.usedRatio;
  const ratioLabel =
    ratio == null
      ? undefined
      : ratio > 0 && ratio < 0.001
        ? '< ' + percentage.format(0.001)
        : percentage.format(ratio);
  const statusLevel = snapshot?.pausedByUser
    ? 'userPaused'
    : snapshot?.allowed
      ? snapshot.mergeLevel
      : 'exhausted';
  async function submit() {
    if (savingRef.current || !changed) return;
    savingRef.current = true;
    generation.current++;
    setSaving(true);
    setSaved(false);
    setError('');
    try {
      const value = await writeBudget(save, {
        ...(limitChanged
          ? {
              limit:
                limit === 'unlimited' ? null : (Number(limit) as BackgroundBudgetSnapshot['limit']),
            }
          : {}),
        ...(resetTimeChanged ? { resetTime } : {}),
      });
      setSnapshot(value);
      setDraftLimit((current) => (current === draftLimit ? undefined : current));
      setDraftResetTime((current) => (current === draftResetTime ? undefined : current));
      setSaved(true);
    } catch {
      setError('save');
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  }
  async function changeSwitch(change: Pick<BackgroundBudgetUpdate, 'remindersEnabled' | 'paused'>) {
    const request = ++generation.current;
    savingRef.current = true;
    setPendingSwitch(change);
    setError('');
    setSaved(false);
    try {
      const value = await writeBudget(save, change);
      if (request === generation.current) setSnapshot(value);
    } catch {
      if (request === generation.current) {
        // A lost response can follow a committed update. Read back before offering another edit.
        setSnapshot(undefined);
        setError('switch');
        setRefresh((v) => v + 1);
      }
    } finally {
      if (request === generation.current) {
        savingRef.current = false;
        setPendingSwitch(undefined);
      }
    }
  }
  return (
    <section className="background-budget-panel" aria-labelledby="background-budget-title">
      <div className="usage-section-heading budget-heading">
        <h3 id="background-budget-title">{t('budget.title')}</h3>
        <div className="budget-heading-actions">
          {snapshot && (
            <span className={`budget-level budget-level-${statusLevel}`}>
              {t(`budget.level.${statusLevel}`)}
            </span>
          )}
          <IconButton
            icon="refresh"
            label={t('budget.refresh')}
            disabled={saving || pendingSwitch !== undefined}
            onClick={() => setRefresh((v) => v + 1)}
          />
        </div>
      </div>
      {error === 'switch' && snapshot && (
        <FeedbackToast tone="danger">{t('settings.output.changeUnconfirmed')}</FeedbackToast>
      )}
      {(error === 'load' || error === 'save') && (
        <FeedbackToast
          tone="danger"
          timeout={0}
          action={{
            children: t('settings.modelUsage.retry'),
            onPress: () => (error === 'save' ? void submit() : setRefresh((v) => v + 1)),
            isDisabled: saving,
          }}
        >
          {t(error === 'save' ? 'budget.saveError' : 'budget.loadError')}
        </FeedbackToast>
      )}
      {!snapshot && error !== 'load' && <p role="status">{t('budget.loading')}</p>}
      {snapshot && budgetReset && (
        <>
          <div className="budget-total">
            <strong data-testid="budget-used">{format(snapshot.usedTokens)}</strong>
            <span>
              {snapshot.limit === null
                ? t('budget.unlimitedUnit')
                : '/ ' + formatLimit(snapshot.limit)}
            </span>
          </div>
          {snapshot.limit !== null && ratio != null && (
            <div className="budget-progress">
              <progress
                aria-label={t('budget.progress')}
                aria-valuetext={ratioLabel}
                max={1}
                value={Math.min(1, ratio)}
              />
              <span>{ratioLabel}</span>
            </div>
          )}
          <p className="budget-reset">
            <span>{t('budget.reset')}</span>
            <time dateTime={snapshot.cycleEnd}>{budgetReset.reset}</time>
            <span>
              {t('budget.resetTimezone', {
                timezone:
                  budgetReset.timezone === Intl.DateTimeFormat().resolvedOptions().timeZone
                    ? t('budget.localTime')
                    : budgetReset.timezone,
              })}
            </span>
          </p>
          {snapshot.pendingTimezone && (
            <p className="usage-note">
              {t('budget.pendingTimezone', { timezone: snapshot.pendingTimezone })}
            </p>
          )}
          <p className="usage-note budget-scope">{t('budget.scope')}</p>
          <SettingsFormRow
            className="budget-setting-row"
            label={t('budget.pauseAll')}
            labelId="budget-pause-label"
            description={<span id="budget-pause-help">{t('budget.pauseAllHelp')}</span>}
            action={
              <UiSwitch
                as="input"
                id="budget-pause"
                aria-labelledby="budget-pause-label"
                aria-describedby="budget-pause-help"
                checked={pendingSwitch?.paused ?? snapshot.pausedByUser}
                disabled={saving || pendingSwitch !== undefined}
                onChange={(e) => void changeSwitch({ paused: e.target.checked })}
              />
            }
          />
          <h3 className="budget-settings-heading">{t('budget.settings')}</h3>
          <form
            className="budget-form"
            onSubmit={(event) => {
              event.preventDefault();
              void submit();
            }}
          >
            <SettingsFormRow
              className="budget-setting-row"
              label={t('budget.limit')}
              labelId="budget-limit-label"
              action={
                <Select
                  aria-labelledby="budget-limit-label"
                  className="budget-limit-select"
                  variant="secondary"
                  isDisabled={saving}
                  value={limit}
                  onOpenChange={(open: boolean) => {
                    if (open) setLimitPortal(limitTrigger.current?.closest('dialog') ?? undefined);
                  }}
                  onChange={(next: Key | null) => {
                    if (typeof next !== 'string') return;
                    setDraftLimit(next);
                    setSaved(false);
                  }}
                >
                  <Select.Trigger ref={limitTrigger}>
                    <Select.Value>
                      {() =>
                        limit === 'unlimited' ? t('budget.unlimited') : formatLimit(Number(limit))
                      }
                    </Select.Value>
                    <Select.Indicator />
                  </Select.Trigger>
                  <Select.Popover
                    className="budget-limit-popover"
                    placement="bottom end"
                    isNonModal
                    {...(limitPortal && {
                      boundaryElement: limitPortal,
                      UNSTABLE_portalContainer: limitPortal,
                    })}
                  >
                    <ListBox>
                      {backgroundBudgetLimits.map((value) => (
                        <ListBox.Item key={value} id={String(value)}>
                          {t('budget.tokenAmount', { amount: format(value) })}
                        </ListBox.Item>
                      ))}
                      <ListBox.Item id="unlimited">{t('budget.unlimited')}</ListBox.Item>
                    </ListBox>
                  </Select.Popover>
                </Select>
              }
            />
            <SettingsFormRow
              className="budget-setting-row"
              label={t('budget.resetTime')}
              action={
                <I18nProvider locale={desktopLanguage()}>
                  <SettingsTimeSelect
                    hideLabel
                    label={t('budget.resetTime')}
                    hour={Number(resetTime.slice(0, 2))}
                    minute={Number(resetTime.slice(3, 5))}
                    disabled={saving}
                    onTime={(hour, minute) => {
                      const time = [hour, minute].map((value) => String(value).padStart(2, '0'));
                      setDraftResetTime(time.join(':'));
                      setSaved(false);
                    }}
                  />
                </I18nProvider>
              }
            />
            {changed && (
              <div className="budget-form-actions">
                <p className="usage-note">{t('budget.editHelp')}</p>
                <button
                  type="submit"
                  className="pill primary"
                  disabled={saving || pendingSwitch !== undefined}
                >
                  {saving ? t('budget.saving') : t('budget.save')}
                </button>
              </div>
            )}
          </form>
          {saved && <FeedbackToast>{t('budget.saved')}</FeedbackToast>}
          <SettingsFormRow
            className="budget-setting-row"
            label={t('budget.remindersEnabled')}
            labelId="budget-reminders-label"
            description={<span id="budget-reminders-help">{t('budget.remindersHelp')}</span>}
            action={
              <UiSwitch
                as="input"
                id="budget-reminders"
                aria-labelledby="budget-reminders-label"
                aria-describedby="budget-reminders-help"
                checked={pendingSwitch?.remindersEnabled ?? snapshot.remindersEnabled}
                disabled={saving || pendingSwitch !== undefined}
                onChange={(e) => void changeSwitch({ remindersEnabled: e.target.checked })}
              />
            }
          />
          <details className="ui-disclosure budget-breakdown">
            <summary>{t('budget.viewBreakdown')}</summary>
            {snapshot.limit !== null && (
              <p className="budget-balance">
                {t('budget.balance', {
                  remaining: format(snapshot.remainingTokens),
                  limit: format(snapshot.limit),
                })}
              </p>
            )}
            <div className="budget-coverage">
              {(['user', 'background', 'unknown'] as const).map((source) => (
                <div key={source}>
                  <strong>{t(`budget.source.${source}`)}</strong>
                  <span>
                    {t('budget.tokenAmount', {
                      amount: format(snapshot.usage[source].totalTokens),
                    })}
                  </span>
                  <small>
                    {t('budget.coverage', {
                      known: snapshot.usage[source].usageCalls,
                      total: snapshot.usage[source].calls,
                    })}
                  </small>
                </div>
              ))}
            </div>
            <p className="usage-note">{t('budget.accounting')}</p>
            <p className="usage-note">{t('budget.boundary')}</p>
          </details>
        </>
      )}
    </section>
  );
}
