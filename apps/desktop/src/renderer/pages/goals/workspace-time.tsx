import { useRef, useState } from 'react';
import * as Popover from '@radix-ui/react-popover';
import { t } from '../../i18n/locale.js';
import { DateInput, TimeInput } from '../../ui/date-input.js';
import { Icon } from '../../ui/components.js';
import { formatDayDividerLabel } from './goal-updates.js';
import type { TaskFields } from './task-fields.js';

type Parts = TaskFields['dueAt'];

export function WorkspaceTime({
  label,
  value,
  disabled,
  onChange,
}: {
  label: string;
  value: Parts;
  disabled: boolean;
  onChange(value: Parts): void;
}) {
  const trigger = useRef<HTMLButtonElement>(null);
  const [draft, setDraft] = useState<Parts>();
  const text = value.date
    ? [formatDayDividerLabel(new Date(value.date + 'T12:00:00')), value.time].join(' ').trim()
    : t('desktop.task.selectTime');
  function apply(value: Parts) {
    onChange(value);
    setDraft(undefined);
  }
  return (
    <div>
      <span>{label}</span>
      <Popover.Root open={!!draft} onOpenChange={(open) => setDraft(open ? value : undefined)}>
        <Popover.Trigger
          ref={trigger}
          type="button"
          aria-label={label + ' ' + text}
          disabled={disabled}
          className="sheet-date"
        >
          <Icon name="calendar" />
          {text}
        </Popover.Trigger>
        <Popover.Portal container={trigger.current?.closest('dialog')}>
          {draft && (
            <Popover.Content
              align="start"
              sideOffset={5}
              collisionPadding={12}
              className="sheet-time-picker"
              data-picker-root=""
              aria-label={label}
            >
              <strong>{label}</strong>
              <div className="goal-task-time">
                <DateInput
                  value={draft.date}
                  onValueChange={(date) => setDraft({ ...draft, date })}
                />
                <TimeInput
                  value={draft.time}
                  onValueChange={(time) => setDraft({ ...draft, time })}
                />
              </div>
              <footer className="sheet-actions">
                {value.date && (
                  <button type="button" onClick={() => apply({ date: '', time: '' })}>
                    {t('desktop.sessionReferences.clear')}
                  </button>
                )}
                <button type="button" onClick={() => setDraft(undefined)}>
                  {t('desktop.action.cancel')}
                </button>
                <button
                  type="button"
                  className="sheet-save"
                  disabled={!draft.date}
                  onClick={() => apply(draft)}
                >
                  {t('desktop.task.confirmTime')}
                </button>
              </footer>
            </Popover.Content>
          )}
        </Popover.Portal>
      </Popover.Root>
    </div>
  );
}
