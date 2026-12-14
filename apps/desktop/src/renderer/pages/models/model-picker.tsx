import * as Popover from '@radix-ui/react-popover';
import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import type { RuntimeKind, RuntimeModel } from '@hi-harness/contracts';
import { Icon } from '../../ui/components.js';
import { harnessLabels, runtimeIcons } from '../harnesses/harness-settings.js';
import { t } from '../../i18n/locale.js';
import { modelKey } from './model-catalog.js';
import { pickerSourceId, pickerSources, type PickerGroup } from './model-picker-groups.js';
import './model-picker.css';

function knownRuntime(kind: RuntimeKind | undefined): kind is keyof typeof harnessLabels {
  return !!kind && Object.hasOwn(harnessLabels, kind);
}

function ModelIcon({
  model,
  kind,
}: {
  model?: RuntimeModel | undefined;
  kind?: RuntimeKind | undefined;
}) {
  const image =
    model?.iconUrl ??
    (model?.source === 'native' && knownRuntime(kind) ? runtimeIcons[kind] : undefined);
  const [failed, setFailed] = useState<string>();
  return image && failed !== image ? (
    <img
      className="model-picker-icon"
      src={image}
      alt=""
      referrerPolicy="no-referrer"
      onError={() => setFailed(image)}
    />
  ) : (
    <Icon name="chip" />
  );
}

function moveFocus(event: KeyboardEvent<HTMLElement>) {
  // Nested Radix portals bubble through React parents.
  if (!event.currentTarget.contains(event.target as Node)) return;
  const horizontal = (event.target as HTMLElement).closest('.model-picker-sources');
  const keys = horizontal ? ['ArrowLeft', 'ArrowRight'] : ['ArrowUp', 'ArrowDown'];
  if (!keys.includes(event.key) && !['Home', 'End'].includes(event.key)) return;
  const buttons = Array.from(
    (horizontal ?? event.currentTarget).querySelectorAll<HTMLButtonElement>(
      'button:not(:disabled)',
    ),
  );
  if (!buttons.length) return;
  event.preventDefault();
  const index = buttons.indexOf(document.activeElement as HTMLButtonElement);
  const next =
    event.key === 'Home'
      ? 0
      : event.key === 'End'
        ? buttons.length - 1
        : (index + (event.key === keys[0] ? -1 : 1) + buttons.length) % buttons.length;
  buttons[next]?.focus();
  if (horizontal) buttons[next]?.click();
}

type RowProps = {
  selected: string;
  committed: string;
  kind: RuntimeKind | undefined;
  choose(model: RuntimeModel, close?: boolean): void;
  inspect(group: PickerGroup, focusLevels?: boolean): void;
  active: string | undefined;
  busy: boolean;
};

function ModelRow({
  group,
  selected,
  committed,
  kind,
  choose,
  inspect,
  active,
  busy = false,
}: RowProps & { group: PickerGroup }) {
  const current = group.models.find((model) => modelKey(model) === selected);
  const committedModel = group.models.find((model) => modelKey(model) === committed);
  const model =
    (current?.available !== false ? current : undefined) ??
    (committedModel?.available !== false ? committedModel : undefined) ??
    group.models.find(
      (m) =>
        m.available !== false &&
        m.reasoningEffort === m.defaultReasoningEffort &&
        !!m.reasoningEffort,
    ) ??
    group.models.find((m) => m.available !== false && m.isDefault) ??
    group.models.find((m) => m.available !== false && m.levelKey === 'high') ??
    group.models.find((m) => m.available !== false) ??
    group.models[0]!;
  const multiple = group.models.length > 1;
  const label = multiple ? group.models[0]!.groupLabel || group.models[0]!.name : model.name;
  const detail =
    model.available === false
      ? model.unavailableReason || t('desktop.chat.unavailable')
      : model.consumptionLabel || (multiple ? undefined : model.levelLabel) || model.budgetLabel;
  return (
    <div
      className="model-picker-row"
      data-selected={!!current}
      data-active={active === group.id}
      data-group-id={group.id}
    >
      <button
        type="button"
        className="model-picker-choice"
        aria-pressed={!!current}
        disabled={busy || model.available === false}
        data-ui-tooltip={[model.name, model.unavailableReason, model.budgetLabel]
          .filter(Boolean)
          .join(' · ')}
        onClick={() => {
          inspect(group);
          choose(model, !multiple);
        }}
      >
        <ModelIcon model={model} kind={kind} />
        <span>{label}</span>
        {detail && <small>{detail}</small>}
      </button>
    </div>
  );
}

export function ModelPicker({
  models,
  kind,
  selected,
  placeholder,
  unlisted,
  label,
  disabled,
  busy = false,
  onSelect,
  onSettings,
}: {
  models: readonly RuntimeModel[];
  kind: RuntimeKind | undefined;
  selected: string;
  placeholder: string;
  unlisted: string | undefined;
  label: string;
  disabled: boolean;
  busy?: boolean;
  onSelect(key: string): void;
  onSettings(): void;
}) {
  const [open, setOpen] = useState(false);
  const [sourceId, setSourceId] = useState('');
  const [draftKey, setDraftKey] = useState<string>();
  const cancelClose = useRef(false);
  const [activeGroupId, setActiveGroupId] = useState<string>();
  const panel = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (disabled) {
      setOpen(false);
      setDraftKey(undefined);
      cancelClose.current = false;
    }
  }, [disabled]);

  const sources = useMemo(
    () =>
      pickerSources(
        models,
        knownRuntime(kind) ? harnessLabels[kind] : kind || t('desktop.chat.nativeRuntimeModel'),
      ),
    [models, kind],
  );
  const selectedModel = models.find((m) => modelKey(m) === selected);
  const modelName = selectedModel?.name || unlisted || placeholder;
  const selectedSourceId = selectedModel && pickerSourceId(selectedModel);
  const source = sources.find((s) => s.id === (sourceId || selectedSourceId)) ?? sources[0];
  const groups = [...(source?.groups.values() ?? [])];
  const visualKey = open && draftKey !== undefined ? draftKey : selected;
  const selectedGroup = groups.find((group) => group.models.some((m) => modelKey(m) === visualKey));
  const activeGroup =
    groups.find((group) => group.id === activeGroupId) ?? selectedGroup ?? groups[0];

  function openPicker() {
    setDraftKey(undefined);
    cancelClose.current = false;
    setSourceId(selectedSourceId ?? '');
    setActiveGroupId(undefined);
    setOpen(true);
  }

  const rows = {
    kind,
    selected: visualKey,
    committed: selected,
    active: activeGroup?.id,
    busy,
    inspect(group: PickerGroup, focusLevels = false) {
      setActiveGroupId(group.id);
      if (focusLevels)
        requestAnimationFrame(() => {
          const container = panel.current?.querySelector('.model-picker-levels');
          (
            container?.querySelector<HTMLButtonElement>(
              'button[aria-pressed="true"]:not(:disabled)',
            ) ?? container?.querySelector<HTMLButtonElement>('button:not(:disabled)')
          )?.focus();
        });
    },
    choose(model: RuntimeModel, close = true) {
      if (busy) return;
      const key = modelKey(model);
      setDraftKey(close ? undefined : key);
      if (close) {
        setOpen(false);
        if (key !== selected) onSelect(key);
      }
    },
  };
  return (
    <Popover.Root
      open={open && !disabled}
      onOpenChange={(next) => {
        if (next) openPicker();
        else {
          setOpen(false);
          if (
            !cancelClose.current &&
            !busy &&
            draftKey !== undefined &&
            draftKey !== selected &&
            models.some((m) => modelKey(m) === draftKey && m.available !== false)
          )
            onSelect(draftKey);
          cancelClose.current = false;
          setDraftKey(undefined);
        }
      }}
    >
      <Popover.Trigger
        className="ui-select model-picker-trigger"
        disabled={disabled || (busy && !open)}
        aria-label={label}
        aria-description={modelName}
      >
        <ModelIcon model={selectedModel} kind={kind} />
        <span className="ui-select-value">{modelName}</span>
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Content
          ref={panel}
          className={`model-picker-panel${groups.some((group) => group.models.length > 1) ? ' model-picker-expanded' : ''}`}
          aria-label={label}
          side="top"
          align="end"
          sideOffset={6}
          collisionPadding={8}
          onEscapeKeyDown={() => {
            cancelClose.current = true;
          }}
          onOpenAutoFocus={(event) => {
            const target =
              panel.current?.querySelector<HTMLButtonElement>(
                '.model-picker-choice[aria-pressed="true"]:not(:disabled)',
              ) ??
              panel.current?.querySelector<HTMLButtonElement>(
                '.model-picker-choice:not(:disabled)',
              );
            if (!target) return;
            event.preventDefault();
            target.focus();
          }}
        >
          {source && sources.length > 1 && (
            <div
              className="model-picker-sources"
              onKeyDown={moveFocus}
              role="group"
              aria-label={t('desktop.modelPicker.sources')}
            >
              {sources.map((s) => (
                <button
                  type="button"
                  key={s.id}
                  aria-pressed={s.id === source.id}
                  onClick={() => {
                    setSourceId(s.id);
                    setActiveGroupId(undefined);
                  }}
                >
                  {s.label}
                </button>
              ))}
            </div>
          )}
          <div
            className="model-picker-columns"
            onKeyDown={(event) => {
              if (
                event.key === 'ArrowRight' &&
                (event.target as HTMLElement).closest('.model-picker-list')
              ) {
                const row = (event.target as HTMLElement).closest<HTMLElement>('[data-group-id]');
                const group = groups.find((candidate) => candidate.id === row?.dataset.groupId);
                if (group && group.models.length > 1) {
                  event.preventDefault();
                  rows.inspect(group, true);
                }
              } else if (
                event.key === 'ArrowLeft' &&
                (event.target as HTMLElement).closest('.model-picker-levels')
              ) {
                const row =
                  event.currentTarget.querySelector<HTMLButtonElement>(
                    '[data-active="true"] .model-picker-choice:not(:disabled)',
                  ) ??
                  event.currentTarget.querySelector<HTMLButtonElement>(
                    '.model-picker-choice:not(:disabled)',
                  );
                if (row) {
                  event.preventDefault();
                  row.focus();
                }
              }
            }}
          >
            <div className="model-picker-list" key={source?.id} onKeyDown={moveFocus}>
              {unlisted && (
                <button className="model-picker-level" type="button" disabled>
                  {unlisted}
                  <small>{t('desktop.chat.currentSelection')}</small>
                </button>
              )}
              {groups.map((group) => (
                <ModelRow key={group.id} group={group} {...rows} />
              ))}
              {!source && <div className="model-picker-heading">{placeholder}</div>}
            </div>
            {groups.some((group) => group.models.length > 1) && (
              <div
                id="model-picker-levels"
                role="group"
                className="model-picker-levels"
                aria-label={t('desktop.modelPicker.levels')}
                onKeyDown={moveFocus}
              >
                <div className="model-picker-heading">
                  {t('desktop.modelPicker.levels')}
                  {activeGroup?.models.length && activeGroup.models.length > 1
                    ? ` · ${activeGroup.models[0]?.groupLabel || activeGroup.models[0]?.name}`
                    : ''}
                </div>
                {activeGroup &&
                  activeGroup.models.length > 1 &&
                  activeGroup.models.map((model) => (
                    <button
                      type="button"
                      className="model-picker-level"
                      key={modelKey(model)}
                      aria-pressed={modelKey(model) === visualKey}
                      disabled={busy || model.available === false}
                      data-ui-tooltip={model.unavailableReason ?? model.name}
                      onClick={() => rows.choose(model)}
                    >
                      {model.levelLabel || model.levelKey || model.name}
                      {modelKey(model) === visualKey && <Icon name="check" />}
                    </button>
                  ))}
              </div>
            )}
          </div>
          <div className="model-picker-footer">
            <Popover.Close
              onClick={() => {
                cancelClose.current = true;
                onSettings();
              }}
            >
              <Icon name="sliders" />
              {t('desktop.chat.modelSettingsMenu')}
            </Popover.Close>
          </div>
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
}
