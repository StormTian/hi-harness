import {
  useEffect,
  useEffectEvent,
  useId,
  useRef,
  useState,
  type InputHTMLAttributes,
} from 'react';
import flatpickr from 'flatpickr';
import type { Instance } from 'flatpickr/dist/types/instance.js';
import { Mandarin } from 'flatpickr/dist/l10n/zh.js';
import { Icon } from './components.js';
import { desktopLanguage, t } from '../i18n/locale.js';

type Mode = 'date' | 'time';

export type DateInputProps = Omit<
  InputHTMLAttributes<HTMLInputElement>,
  'type' | 'value' | 'onChange'
> & {
  value: string;
  onValueChange(value: string): void;
};

function parseValue(value: string, mode: Mode): Date | undefined {
  if (mode === 'time') {
    if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(value)) return;
    const [hour, minute] = value.split(':').map(Number);
    const date = new Date();
    date.setHours(hour!, minute!, 0, 0);
    return date;
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return;
  const [year, month, day] = value.split('-').map(Number);
  if (!year || !month || !day) return;
  // 不经 UTC 解析，同时避免 Date 构造器把 00–99 年解释为 1900–1999 年。
  const date = new Date(0);
  date.setHours(0, 0, 0, 0);
  date.setFullYear(year, month - 1, day);
  if (date.getFullYear() === year && date.getMonth() === month - 1 && date.getDate() === day)
    return date;
}

function validationMessage(value: string, mode: Mode, min: string, max: string) {
  if (!value) return '';
  if (!parseValue(value, mode))
    return t(mode === 'date' ? 'desktop.dateInput.invalidDate' : 'desktop.dateInput.invalidTime');
  const lower = parseValue(min, mode) ? min : '';
  const upper = parseValue(max, mode) ? max : '';
  const outside =
    mode === 'time' && lower && upper && lower > upper
      ? value > upper && value < lower
      : (lower && value < lower) || (upper && value > upper);
  return outside ? t('desktop.dateInput.outsideRange') : '';
}

function positionCalendar(picker: Instance, input: HTMLInputElement) {
  const calendar = picker.calendarContainer;
  const bounds = input.getBoundingClientRect();
  const dialog = input.closest('dialog')?.getBoundingClientRect();
  const edgeTop = Math.max(8, (dialog?.top ?? 0) + 8);
  const edgeBottom = Math.min(window.innerHeight - 8, (dialog?.bottom ?? window.innerHeight) - 8);
  const edgeLeft = Math.max(8, (dialog?.left ?? 0) + 8);
  const edgeRight = Math.min(window.innerWidth - 8, (dialog?.right ?? window.innerWidth) - 8);
  calendar.style.maxHeight = `${Math.max(0, edgeBottom - edgeTop)}px`;
  const width = calendar.offsetWidth;
  const height = calendar.offsetHeight;
  const preferredTop =
    edgeBottom - bounds.bottom < height + 6 && bounds.top - edgeTop > height + 6
      ? bounds.top - height - 6
      : bounds.bottom + 6;
  const top = Math.max(edgeTop, Math.min(preferredTop, edgeBottom - height));
  const left = Math.max(edgeLeft, Math.min(bounds.left, edgeRight - width));
  const parent = calendar.offsetParent;
  if (
    parent instanceof HTMLElement &&
    parent !== document.body &&
    parent !== document.documentElement
  ) {
    const origin = parent.getBoundingClientRect();
    calendar.style.top = `${top - origin.top + parent.scrollTop - parent.clientTop}px`;
    calendar.style.left = `${left - origin.left + parent.scrollLeft - parent.clientLeft}px`;
  } else {
    calendar.style.top = `${top + window.scrollY}px`;
    calendar.style.left = `${left + window.scrollX}px`;
  }
  calendar.style.right = 'auto';
}

function PickerInput({
  mode,
  value,
  onValueChange,
  className,
  disabled,
  readOnly,
  min,
  max,
  placeholder,
  onClick,
  onKeyDown,
  ...props
}: DateInputProps & { mode: Mode }) {
  const input = useRef<HTMLInputElement>(null);
  const proxy = useRef<HTMLInputElement>(null);
  const wrapper = useRef<HTMLSpanElement>(null);
  const picker = useRef<Instance | undefined>(undefined);
  const timeEdited = useRef(false);
  const [draft, setDraft] = useState(value);
  const [open, setOpen] = useState(false);
  const calendarId = useId();
  const language = desktopLanguage();
  const minimum = min === undefined ? '' : String(min);
  const maximum = max === undefined ? '' : String(max);
  const message = validationMessage(draft, mode, minimum, maximum);
  const pickerLabel = t(
    mode === 'date' ? 'desktop.dateInput.chooseDate' : 'desktop.dateInput.chooseTime',
  );
  const initialValue = useEffectEvent(() => value);
  const receiveValue = useEffectEvent((next: string) => {
    if (disabled || readOnly) return;
    setDraft(next);
    input.current?.setCustomValidity(validationMessage(next, mode, minimum, maximum));
    if (next !== value) onValueChange(next);
  });

  useEffect(() => {
    const visible = input.current;
    const hidden = proxy.current;
    if (!visible || !hidden) return;
    const initial = parseValue(initialValue(), mode);
    const instance = flatpickr(hidden, {
      allowInput: false,
      clickOpens: false,
      disableMobile: true,
      enableTime: mode === 'time',
      noCalendar: mode === 'time',
      time_24hr: true,
      minuteIncrement: 1,
      autoFillDefaultTime: false,
      dateFormat: mode === 'date' ? 'Y-m-d' : 'H:i',
      ...(initial && { defaultDate: initial }),
      appendTo: visible.closest<HTMLElement>('[data-picker-root], dialog') ?? document.body,
      positionElement: visible,
      position: (self) => positionCalendar(self, visible),
      ignoredFocusElements: wrapper.current ? [wrapper.current] : [],
      locale:
        language === 'zh-CN'
          ? {
              ...Mandarin,
              yearAriaLabel: t('desktop.cards.year'),
              monthAriaLabel: t('desktop.cards.month'),
              hourAriaLabel: t('desktop.cards.hour'),
              minuteAriaLabel: t('desktop.cards.minute'),
            }
          : 'en',
      onChange: (_dates, next, self) => {
        // Flatpickr 的时分 blur 会创建默认值；只聚焦或关闭空字段不算编辑。
        if (mode === 'time' && !timeEdited.current && !initialValue()) {
          self.clear(false);
          return;
        }
        receiveValue(next);
      },
      onOpen: () => {
        timeEdited.current = false;
        setOpen(true);
      },
      onClose: (_dates, _next, self) => {
        setOpen(false);
        if (mode === 'time' && !timeEdited.current && !initialValue()) self.clear(false);
        if (self.calendarContainer.contains(document.activeElement))
          visible.focus({ preventScroll: true });
      },
    });
    instance.calendarContainer.classList.add('hh-date-calendar');
    if (mode === 'time') instance.calendarContainer.classList.add('hh-time-calendar');
    instance.calendarContainer.id = calendarId;
    instance.calendarContainer.setAttribute('role', 'dialog');
    instance.calendarContainer.setAttribute('aria-label', pickerLabel);
    picker.current = instance;
    const markTimeEdit = (event: Event) => {
      if (
        mode === 'time' &&
        event.target instanceof Node &&
        instance.timeContainer?.contains(event.target)
      )
        timeEdited.current = true;
    };
    const handleCalendarKey = (event: KeyboardEvent) => {
      const inTime = event.target instanceof Node && instance.timeContainer?.contains(event.target);
      if (inTime && (event.key === 'ArrowUp' || event.key === 'ArrowDown')) markTimeEdit(event);
      if (event.key !== 'Tab') return;
      const timeFields = [
        instance.hourElement,
        instance.minuteElement,
        instance.secondElement,
        instance.amPM,
      ].filter((element): element is HTMLInputElement | HTMLSpanElement => Boolean(element));
      const timeBoundary =
        inTime && event.target === timeFields[event.shiftKey ? 0 : timeFields.length - 1];
      const dayBoundary =
        event.shiftKey &&
        event.target instanceof Node &&
        instance.daysContainer?.contains(event.target);
      if (!timeBoundary && !dayBoundary) return;
      // 实例原本会返回 self._input；代理不可聚焦，改为返回实际可见的字段。
      event.preventDefault();
      event.stopPropagation();
      instance.close();
      visible.focus({ preventScroll: true });
    };
    instance.calendarContainer.addEventListener('input', markTimeEdit, true);
    instance.calendarContainer.addEventListener('increment', markTimeEdit, true);
    instance.calendarContainer.addEventListener('keydown', handleCalendarKey, true);
    const reposition = () => {
      if (instance.isOpen) positionCalendar(instance, visible);
    };
    window.addEventListener('scroll', reposition, true);
    return () => {
      window.removeEventListener('scroll', reposition, true);
      instance.calendarContainer.removeEventListener('input', markTimeEdit, true);
      instance.calendarContainer.removeEventListener('increment', markTimeEdit, true);
      instance.calendarContainer.removeEventListener('keydown', handleCalendarKey, true);
      picker.current = undefined;
      instance.destroy();
    };
  }, [mode, language, calendarId]);

  useEffect(() => {
    const instance = picker.current;
    if (!instance) return;
    if (mode === 'date') {
      instance.set('minDate', parseValue(minimum, mode));
      instance.set('maxDate', parseValue(maximum, mode));
    } else {
      instance.set('minTime', parseValue(minimum, mode));
      instance.set('maxTime', parseValue(maximum, mode));
    }
    const current = parseValue(initialValue(), mode);
    if (current) instance.setDate(current, false);
  }, [minimum, maximum, mode, language]);

  useEffect(() => {
    setDraft(value);
    const date = parseValue(value, mode);
    if (date) picker.current?.setDate(date, false);
    else {
      timeEdited.current = false;
      picker.current?.clear(false);
    }
  }, [value, mode, language]);

  useEffect(() => {
    input.current?.setCustomValidity(message);
  }, [message]);

  useEffect(() => {
    if (disabled || readOnly) picker.current?.close();
  }, [disabled, readOnly]);

  const showPicker = () => {
    if (!disabled && !readOnly) picker.current?.open();
  };
  return (
    <span
      ref={wrapper}
      className="hh-date-input"
      data-field-variant="secondary"
      data-mode={mode}
      data-disabled={disabled || undefined}
      data-readonly={readOnly || undefined}
    >
      <input
        {...props}
        ref={input}
        type="text"
        className={['hh-date-input-value', className].filter(Boolean).join(' ')}
        value={draft}
        disabled={disabled}
        readOnly={readOnly}
        min={min}
        max={max}
        placeholder={placeholder ?? (mode === 'date' ? 'YYYY-MM-DD' : 'HH:mm')}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls={calendarId}
        aria-invalid={props['aria-invalid'] ?? (message ? true : undefined)}
        onChange={(event) => {
          const next = event.currentTarget.value;
          const error = validationMessage(next, mode, minimum, maximum);
          setDraft(next);
          event.currentTarget.setCustomValidity(error);
          if (!error) {
            const date = parseValue(next, mode);
            if (date) picker.current?.setDate(date, false);
            else picker.current?.clear(false);
            if (next !== value) onValueChange(next);
          }
        }}
        onClick={(event) => {
          onClick?.(event);
          if (!event.defaultPrevented) showPicker();
        }}
        onKeyDown={(event) => {
          onKeyDown?.(event);
          if (event.defaultPrevented) return;
          if (event.key === 'ArrowDown' && !disabled && !readOnly) {
            event.preventDefault();
            showPicker();
            const instance = picker.current;
            (
              instance?.selectedDateElem ??
              instance?.todayDateElem ??
              instance?.calendarContainer.querySelector<HTMLElement>(
                mode === 'time' ? '.flatpickr-hour' : '.flatpickr-day:not(.flatpickr-disabled)',
              )
            )?.focus();
          } else if (event.key === 'Escape' && open) {
            event.preventDefault();
            event.stopPropagation();
            picker.current?.close();
          }
        }}
      />
      <button
        type="button"
        className="hh-date-input-trigger"
        tabIndex={-1}
        disabled={disabled || readOnly}
        aria-label={pickerLabel}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls={calendarId}
        onMouseDown={(event) => event.preventDefault()}
        onClick={() => {
          input.current?.focus({ preventScroll: true });
          if (!disabled && !readOnly) picker.current?.toggle();
        }}
      >
        <Icon name={mode === 'date' ? 'calendar' : 'clock'} />
      </button>
      {/* Flatpickr 只操作代理字段，避免其宽松解析覆盖手输草稿；代理不参与表单提交。 */}
      <input
        ref={proxy}
        data-hh-date-proxy=""
        hidden
        tabIndex={-1}
        aria-hidden="true"
        style={{ display: 'none' }}
      />
    </span>
  );
}

export function DateInput(props: DateInputProps) {
  return <PickerInput {...props} mode="date" />;
}

export function TimeInput(props: DateInputProps) {
  return <PickerInput {...props} mode="time" />;
}
