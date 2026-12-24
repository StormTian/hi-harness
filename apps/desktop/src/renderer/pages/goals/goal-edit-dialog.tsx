import { goalTitleLimit } from '@hi-harness/contracts';
import { Input } from '@heroui/react/input';
import { TextArea } from '@heroui/react/textarea';
import type { GoalEditResult } from '@hi-harness/client-sdk';
import type { Goal } from '@hi-harness/contracts';
import { useEffect, useRef, useState } from 'react';
import { client } from '../../host/chat-client.js';
import { t } from '../../i18n/locale.js';
import { Drawer } from '../../ui/components.js';
import { GoalRuleFields, type RuleRow } from './goal-rule-fields.js';
import { LoadingLabel } from '../../ui/loading.js';
import { UiEmptyState } from '../../ui/ui-empty-state.js';

type Props = {
  goalId: string;
  onClose(): void;
  onSaved(goal: GoalEditResult<Goal>): void;
};

export function GoalEditDialog({ goalId, onClose, onSaved }: Props) {
  const [original, setOriginal] = useState<Goal>();
  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');
  const [rules, setRules] = useState<RuleRow[]>([]);
  const [error, setError] = useState<'load' | 'conflict' | 'unknown'>();
  const [loadAttempt, setLoadAttempt] = useState(0);
  const [saving, setSaving] = useState(false);
  const pending = useRef(false);
  const live = useRef(false);

  useEffect(() => {
    let cancelled = false;
    live.current = true;
    void client.goal(goalId).then(
      (goal) => {
        if (cancelled) return;
        if (goal.state !== 'active' && goal.state !== 'paused') {
          setError('conflict');
          return;
        }
        setOriginal(goal);
        setTitle(goal.title);
        setDescription(goal.description);
        setRules(goal.rules.map((value, id) => ({ id, value })));
      },
      () => {
        if (!cancelled) setError('load');
      },
    );
    return () => {
      cancelled = true;
      live.current = false;
    };
  }, [goalId, loadAttempt]);

  const changed =
    original &&
    (title !== original.title ||
      description !== original.description ||
      rules.length !== original.rules.length ||
      rules.some(({ value }, i) => value !== original.rules[i]));
  const valid =
    changed && title.trim() && description.trim() && rules.every(({ value }) => value.trim());

  async function save() {
    if (!original || !valid || pending.current || error) return;
    pending.current = true;
    setSaving(true);
    try {
      const saved = await client.editGoal(
        original.goalId,
        {
          title,
          description,
          rules: rules.map(({ value }) => value),
        },
        original.revision,
      );
      if (live.current) onSaved(saved);
    } catch (cause) {
      if (!live.current) return;
      const code = cause instanceof Error ? cause.message : String(cause);
      setError(code === 'conflict' || code === 'invalid_transition' ? 'conflict' : 'unknown');
    } finally {
      pending.current = false;
      if (live.current) setSaving(false);
    }
  }

  return (
    <Drawer
      title={t('desktop.goal.edit')}
      className="prd-dialog goal-edit-dialog"
      placement="center"
      onClose={() => {
        if (!pending.current) onClose();
      }}
    >
      {!original && !error && <LoadingLabel>{t('desktop.action.loading')}</LoadingLabel>}
      {!original && error && (
        <UiEmptyState
          size="sm"
          role="alert"
          title={t(
            error === 'load' ? 'settings.App.couldNotLoadGoalDetails' : 'desktop.goal.ended',
          )}
        >
          {error === 'load' && (
            <button
              className="pill"
              type="button"
              onClick={() => {
                setError(undefined);
                setLoadAttempt((count) => count + 1);
              }}
            >
              {t('desktop.items.reload')}
            </button>
          )}
        </UiEmptyState>
      )}
      {original && (
        <form
          className="goal-create-form"
          onSubmit={(event) => {
            event.preventDefault();
            void save();
          }}
        >
          <div className="goal-edit-fields">
            <label>
              {t('desktop.goal.name')}
              <Input
                variant="secondary"
                fullWidth
                required
                autoFocus
                value={title}
                maxLength={goalTitleLimit}
                disabled={saving}
                onChange={(event) => setTitle(event.target.value)}
              />
            </label>
            <label>
              {t('desktop.goal.description')}
              <TextArea
                variant="secondary"
                fullWidth
                required
                rows={5}
                value={description}
                disabled={saving}
                onChange={(event) => setDescription(event.target.value)}
              />
            </label>
            <GoalRuleFields
              rows={rules}
              change={setRules}
              disabled={saving}
              originalCount={original.rules.length}
            />
          </div>
          <footer>
            {error && (
              <p role="alert">
                {t(
                  error === 'conflict'
                    ? 'desktop.goal.editConflict'
                    : 'desktop.goal.editUnconfirmed',
                )}
              </p>
            )}
            <button type="button" className="pill" disabled={saving} onClick={onClose}>
              {t('desktop.action.cancel')}
            </button>
            <button type="submit" className="pill primary" disabled={!valid || saving || !!error}>
              {t(saving ? 'desktop.action.saving' : 'desktop.action.save')}
            </button>
          </footer>
        </form>
      )}
    </Drawer>
  );
}
