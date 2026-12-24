import { TextArea } from '@heroui/react/textarea';
import { useRef } from 'react';
import { t } from '../../i18n/locale.js';
import { Icon, IconButton } from '../../ui/components.js';

export type RuleRow = { id: number; value: string };

export function GoalRuleFields({
  rows,
  change,
  disabled,
  originalCount,
}: {
  rows: RuleRow[];
  change(rows: RuleRow[]): void;
  disabled: boolean;
  originalCount?: number;
}) {
  const nextId = useRef(originalCount ?? 0);
  return (
    <section className="goal-edit-rules" aria-label={t('desktop.goal.trackingRules')}>
      <h3>{t('desktop.goal.trackingRules')}</h3>
      {rows.map(({ id, value }, index) => (
        <div key={id} className="goal-edit-rule">
          <TextArea
            variant="secondary"
            fullWidth
            required={originalCount !== undefined}
            rows={2}
            disabled={disabled}
            aria-label={t('desktop.goal.ruleNumber', { number: index + 1 })}
            autoFocus={id >= (originalCount ?? 0)}
            value={value}
            onChange={(event) => {
              const text = event.target.value;
              change(rows.map((rule) => (rule.id === id ? { id, value: text } : rule)));
            }}
          />
          <IconButton
            icon="close"
            disabled={disabled}
            label={t('desktop.goal.removeRuleNumber', { number: index + 1 })}
            onClick={() => change(rows.filter((rule) => rule.id !== id))}
          />
        </div>
      ))}
      <button
        type="button"
        className="goal-add-task"
        disabled={disabled}
        onClick={() => change([...rows, { id: nextId.current++, value: '' }])}
      >
        <Icon name="plus" />
        {t('desktop.goal.addRule')}
      </button>
    </section>
  );
}
