import { t } from '../i18n/locale.js';
import { useId, useRef, useState, type ReactNode } from 'react';
import * as Select from '@radix-ui/react-select';
import { Icon } from './components.js';

type PickerOption = {
  value: string;
  label: string;
  detail?: string;
  prefix?: string;
  disabled?: boolean;
};

export function UiSelect({
  label,
  fieldDescription,
  accessibleLabel = label,
  className,
  describedBy,
  id,
  placeholder = t('settings.uiSelect.selectAnOption'),
  appearance = 'field',
  triggerIcon,
  hideTriggerValue = false,
  required,
  selectFromMenuOnly,
  value,
  options,
  disabled,
  onChange,
  onOpen,
}: {
  label: string;
  fieldDescription?: string;
  accessibleLabel?: string;
  className?: string;
  describedBy?: string | undefined;
  id?: string;
  placeholder?: string;
  appearance?: 'toolbar' | 'field' | 'compact' | 'inline';
  triggerIcon?: ReactNode;
  hideTriggerValue?: boolean;
  required?: boolean;
  selectFromMenuOnly?: boolean;
  value: string;
  options: readonly PickerOption[];
  disabled?: boolean;
  onChange(value: string): void;
  onOpen?(): void;
}) {
  const trigger = useRef<HTMLButtonElement>(null);
  const menuOpen = useRef(false);
  const descriptionId = useId();
  const [portalContainer, setPortalContainer] = useState<Element | null>(null);
  const select = (
    <Select.Root
      value={value}
      disabled={disabled}
      required={required}
      onValueChange={(next) => {
        if (!selectFromMenuOnly || menuOpen.current) onChange(next);
      }}
      onOpenChange={(open) => {
        menuOpen.current = open;
        if (open) {
          setPortalContainer(trigger.current?.closest('dialog') ?? null);
          onOpen?.();
        }
      }}
    >
      <Select.Trigger
        ref={trigger}
        id={id}
        data-field-variant="secondary"
        className={['ui-select', `ui-select-${appearance}-trigger`, className]
          .filter(Boolean)
          .join(' ')}
        aria-label={accessibleLabel}
        data-ui-tooltip={`${accessibleLabel} · ${options.find((option) => option.value === value)?.label ?? placeholder}`}
        aria-describedby={
          describedBy ?? (appearance === 'field' && fieldDescription ? descriptionId : undefined)
        }
      >
        {appearance === 'toolbar' && <span className="ui-select-label">{label}</span>}
        {triggerIcon}
        <span className="ui-select-value" hidden={hideTriggerValue}>
          <Select.Value placeholder={placeholder} />
        </span>
        <Select.Icon asChild>
          <Icon name="chevron" />
        </Select.Icon>
      </Select.Trigger>
      <Select.Portal container={portalContainer}>
        <Select.Content
          className="ui-select-menu"
          aria-label={accessibleLabel}
          position="popper"
          side={appearance === 'field' || appearance === 'inline' || triggerIcon ? 'bottom' : 'top'}
          align={appearance === 'compact' ? 'end' : 'start'}
          sideOffset={6}
          collisionPadding={12}
        >
          <Select.ScrollUpButton className="ui-select-scroll" aria-hidden="true">
            <Icon name="chevron" />
          </Select.ScrollUpButton>
          <Select.Viewport className="ui-select-options">
            {options.map((option, index) => (
              <Select.Item
                className="ui-select-option"
                key={option.value}
                value={option.value}
                disabled={option.disabled}
                aria-describedby={option.detail ? descriptionId + '-option-' + index : undefined}
              >
                <span className="ui-select-option-text">
                  {option.prefix && (
                    <span className="ui-select-option-prefix" aria-hidden="true">
                      {option.prefix}
                    </span>
                  )}
                  <Select.ItemText>{option.label}</Select.ItemText>
                  {option.detail && (
                    <small id={descriptionId + '-option-' + index}>{option.detail}</small>
                  )}
                </span>
                <Select.ItemIndicator className="ui-select-indicator">
                  <Icon name="check" />
                </Select.ItemIndicator>
              </Select.Item>
            ))}
          </Select.Viewport>
          <Select.ScrollDownButton className="ui-select-scroll" aria-hidden="true">
            <Icon name="chevron" />
          </Select.ScrollDownButton>
        </Select.Content>
      </Select.Portal>
    </Select.Root>
  );
  return appearance !== 'field' ? (
    select
  ) : (
    <div className="ui-select-field">
      <span>{label}</span>
      {fieldDescription && <p id={descriptionId}>{fieldDescription}</p>}
      {select}
    </div>
  );
}
