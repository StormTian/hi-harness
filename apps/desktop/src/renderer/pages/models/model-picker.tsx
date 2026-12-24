import { selectRuntimeModel } from '@hi-harness/contracts/model';
import * as Popover from '@radix-ui/react-popover';
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { type ChatProfile, type RuntimeModelSelection } from '@hi-harness/contracts';
import { Icon } from '../../ui/components.js';
import { LoadingSpinner } from '../../ui/loading.js';
import { UiSearchField } from '../../ui/ui-search-field.js';
import { UiEmptyState } from '../../ui/ui-empty-state.js';
import { t, useDesktopLanguage } from '../../i18n/locale.js';
import {
  groupAntigravityModels,
  modelBaseKey,
  resolveEffectiveEffort,
  formatEffortLabel,
} from './model-catalog.js';
import { isFavorite, type useModelFavorites } from './model-favorites.js';
import {
  pickerSections,
  sectionLimits,
  visibleGroups,
  resolvePickerLevels,
  groupModel,
} from './model-picker-groups.js';
import { useModelPreview } from './use-model-preview.js';
import { ModelIcon, PickerStar, ModelPickerRail, runtimeLabel } from './model-picker-rail.js';
import { ModelPickerLevels } from './model-picker-levels.js';
import { UNCONNECTED_OPENCODE_PROFILE_ID, type Catalog } from './use-runtime-catalogs.js';
import './model-picker.css';

export interface ExecutionSelectionPatch {
  profileId: string;
  model?: RuntimeModelSelection | null;
}
interface PickerProps {
  profileId: string;
  kind: string;
  profiles: ChatProfile[];
  catalogs: ReadonlyMap<string, Catalog>;
  directoryLoading?: boolean | undefined;
  directoryError?: boolean | undefined;
  selected: RuntimeModelSelection | undefined;
  scope: 'goal' | 'history' | 'main';
  sidechatRuntimeIds?: readonly string[] | undefined;
  label: string;
  placeholder: string;
  disabled: boolean;
  busy: boolean;
  favorites: ReturnType<typeof useModelFavorites>;
  loadProfiles(retry?: boolean): void;
  loadCatalog(profileId: string, retry?: boolean): void;
  onSelectExecution(patch: ExecutionSelectionPatch): void;
  onSettings(page: 'runtime' | 'models'): void;
}

function navigate(event: KeyboardEvent<HTMLElement>, search: HTMLInputElement | null) {
  const root = event.currentTarget;
  const target = event.target as HTMLElement;
  if (!root.contains(target) || event.nativeEvent.isComposing) return;
  const column = target.closest<HTMLElement>('[data-column]');
  if (!column) return;
  const { key } = event;
  if (!key.startsWith('Arrow') && key !== 'Enter') return;
  const choices = (element: HTMLElement) => [
    ...element.querySelectorAll<HTMLButtonElement>(
      element.dataset.column === 'models' ? '.model-picker-choice:enabled' : 'button:enabled',
    ),
  ];
  const buttons = choices(column);
  if (key === 'ArrowLeft' || key === 'ArrowRight') {
    const left = key === 'ArrowLeft';
    if (
      target === search &&
      (left ? search.selectionStart !== 0 : search.selectionEnd !== search.value.length)
    )
      return;
    const columns = [...root.querySelectorAll<HTMLElement>('[data-column]')].filter(
      (c) => c === column || c.dataset.column === 'models' || choices(c).length,
    );
    const next =
      columns[(columns.indexOf(column) + (left ? -1 : 1) + columns.length) % columns.length]!;
    const focus =
      next.dataset.column === 'models'
        ? search
        : (next.querySelector<HTMLButtonElement>('button[aria-pressed="true"]:enabled') ??
          choices(next)[0]);
    event.preventDefault();
    focus?.focus();
  } else if (key === 'ArrowUp' || key === 'ArrowDown' || (target === search && key === 'Enter')) {
    event.preventDefault();
    const current = buttons.findIndex((button) => button === target);
    if (key === 'Enter') {
      buttons[0]?.click();
      return;
    }
    const next = key === 'ArrowDown' ? current + 1 : current < 0 ? buttons.length - 1 : current - 1;
    if (next === -1 && column.dataset.column === 'models') search?.focus();
    else buttons[(next + buttons.length) % buttons.length]?.focus();
  }
}

export function ModelPicker(props: PickerProps) {
  const {
    profileId,
    kind,
    catalogs,
    selected,
    profiles,
    favorites,
    scope,
    loadCatalog,
    loadProfiles,
    busy,
  } = props;
  const language = useDesktopLanguage();
  const [open, setOpen] = useState(false);
  const [tab, setTab] = useState<string | null>(profileId);
  const [query, setQuery] = useState('');
  const [expanded, setExpanded] = useState(() => new Set<string>());
  const preview = useModelPreview();
  const search = useRef<HTMLInputElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const [sideOffset, setSideOffset] = useState(14);
  const history = scope === 'history';
  const activeModel = useMemo(
    () =>
      groupAntigravityModels(catalogs.get(profileId)?.items ?? [], kind).find(
        (m) => selected && modelBaseKey(m) === modelBaseKey(selected),
      ),
    [catalogs, profileId, kind, selected],
  );
  const name = activeModel?.groupLabel || activeModel?.name || selected?.id || props.placeholder;
  const effort = activeModel
    ? resolveEffectiveEffort(activeModel, selected)
    : selected?.reasoningEffort;
  const levelLabel = effort
    ? formatEffortLabel(effort)
    : (activeModel?.levelLabel ??
      (activeModel?.levelKey ? formatEffortLabel(activeModel.levelKey) : undefined));
  const availableProfiles = useMemo(
    () =>
      profiles.filter(
        (p) =>
          !history || p.profileId === profileId || props.sidechatRuntimeIds?.includes(p.profileId),
      ),
    [profiles, history, profileId, props.sidechatRuntimeIds],
  );
  const resolvedTab =
    tab === UNCONNECTED_OPENCODE_PROFILE_ID
      ? (availableProfiles.find((p) => p.kind === 'opencode')?.profileId ?? tab)
      : tab;
  const ids = useMemo(
    () =>
      resolvedTab === null
        ? availableProfiles
            .filter((p) => favorites.entries.some((f) => f.profileId === p.profileId))
            .map((p) => p.profileId)
        : [resolvedTab],
    [resolvedTab, availableProfiles, favorites.entries],
  );
  useEffect(() => {
    if (!open) return;
    loadProfiles();
  }, [open, loadProfiles]);
  useEffect(() => {
    if (open) for (const id of ids) loadCatalog(id);
  }, [open, ids, loadCatalog]);
  function browse(id: string | null) {
    search.current?.focus();
    setTab(id);
    setQuery('');
    setExpanded(new Set());
    preview.show();
  }
  function settings(page: 'runtime' | 'models') {
    setOpen(false);
    props.onSettings(page);
  }
  const sections = useMemo(
    () =>
      !open
        ? []
        : ids.flatMap((id) => {
            const runtime = availableProfiles.find((p) => p.profileId === id)?.kind ?? kind;
            const sources = pickerSections(
              groupAntigravityModels(catalogs.get(id)?.items ?? [], runtime),
              runtimeLabel(runtime),
            );
            const limits = sectionLimits(sources);
            const current = id === profileId ? selected : undefined;
            return sources.flatMap((section) => {
              const key = JSON.stringify([id, section.id]);
              const visible = visibleGroups(
                section.groups,
                query,
                expanded.has(key) || resolvedTab === null,
                current,
                limits.get(section.id),
              );
              const items = visible.items.flatMap((group) => {
                const model = groupModel(group, current);
                const favorite = { profileId: id, modelKey: modelBaseKey(group.models[0]!) };
                const starred = isFavorite(favorites.entries, favorite);
                if (resolvedTab === null && !starred) return [];
                return [
                  {
                    ...group,
                    key: JSON.stringify([id, section.id, group.id]),
                    profileId: id,
                    kind: runtime,
                    model,
                    label: model.groupLabel || model.name,
                    favorite,
                    starred,
                    current: !!current && modelBaseKey(current) === modelBaseKey(model),
                  },
                ];
              });
              if (!items.length) return [];
              const native = items[0]!.model.source === 'native' && !items[0]!.model.catalogSource;
              const label =
                native && section.label === runtimeLabel(runtime)
                  ? t('desktop.modelPicker.nativeSource', { name: section.label })
                  : section.label;
              return [
                {
                  key,
                  label:
                    resolvedTab === null && !native ? runtimeLabel(runtime) + ' · ' + label : label,
                  items,
                  more: resolvedTab === null ? 0 : visible.more,
                },
              ];
            });
          }),
    [
      open,
      ids,
      availableProfiles,
      kind,
      catalogs,
      profileId,
      selected,
      favorites.entries,
      resolvedTab,
      expanded,
      query,
      language,
    ],
  );
  const selectedKey = selected ? modelBaseKey(selected) : '';
  const previousSelected = useRef({ profileId, selectedKey });
  useEffect(() => {
    const prev = previousSelected.current;
    previousSelected.current = { profileId, selectedKey };
    if (prev.profileId === profileId && prev.selectedKey === selectedKey) return;
    if (!preview.key) return;
    const previewed = sections
      .flatMap((section) => section.items)
      .find((row) => row.key === preview.key);
    if (
      previewed &&
      (previewed.profileId !== profileId || modelBaseKey(previewed.model) !== selectedKey)
    )
      preview.show();
  }, [profileId, selectedKey, sections, preview]);
  const searching = Boolean(query.trim());
  const items = sections.flatMap((section) => section.items);
  const target =
    items.find((row) => row.key === preview.key) ??
    items.find((row) => row.current) ??
    items.find((row) => row.model.available !== false) ??
    items[0];
  // When previewing another model replaces a focused Thinking Level button, keep keyboard focus inside the popover.
  useLayoutEffect(() => {
    if (!open) return;
    if (document.activeElement === document.body) {
      search.current?.focus({ preventScroll: true });
    }
  }, [open, target?.key, resolvedTab]);
  const levels = target
    ? resolvePickerLevels(target, target.profileId === profileId ? selected : undefined)
    : [];
  const loading = ids.some((id) => !catalogs.has(id) || catalogs.get(id)?.loading);
  const failed = ids.filter((id) => catalogs.get(id)?.error);
  const unavailable =
    !loading && !searching && !items.length
      ? availableProfiles.find(
          (p) =>
            p.profileId === resolvedTab &&
            p.availability === 'unavailable' &&
            (!p.desktopDefaultConnection || p.connectionFailure),
        )
      : undefined;
  const error = failed.length > 0 || props.directoryError || unavailable;
  const enabled = items.filter((row) => row.model.available !== false).slice(0, 9);
  function choose(row: (typeof items)[number], model?: RuntimeModelSelection) {
    if (busy || (!model && row.model.available === false)) return;
    preview.show(row.key);
    const reasoningEffort = resolveEffectiveEffort(row.model, selected);
    props.onSelectExecution({
      profileId: row.profileId,
      model: model ?? selectRuntimeModel({ ...row.model, reasoningEffort }),
    });
  }
  function onKeyDown(event: KeyboardEvent<HTMLElement>) {
    if (event.nativeEvent.isComposing || !event.currentTarget.contains(event.target as Node))
      return;
    if ((event.metaKey || event.ctrlKey) && /^[1-9]$/.test(event.key)) {
      event.preventDefault();
      const row = enabled[Number(event.key) - 1];
      if (row) {
        if ((event.target as HTMLElement).closest('.model-picker-levels')) search.current?.focus();
        choose(row);
      }
    } else navigate(event, search.current);
  }
  const canSwitchToPi =
    resolvedTab &&
    resolvedTab !== profileId &&
    availableProfiles.some((p) => p.profileId === resolvedTab && p.kind === 'pi') &&
    !items.length &&
    !loading &&
    !searching;
  return (
    <Popover.Root
      open={open}
      onOpenChange={(next) => {
        if (next) {
          // Keep the entire editor clickable, including when a draft spans several lines.
          const button = trigger.current;
          const composer = button?.closest('.composer');
          if (button && composer)
            setSideOffset(
              button.getBoundingClientRect().top - composer.getBoundingClientRect().top + 14,
            );
          browse(profileId);
        } else preview.show();
        setOpen(next);
      }}
    >
      <Popover.Trigger
        ref={trigger}
        className="ui-select model-picker-trigger"
        disabled={props.disabled}
        aria-label={props.label}
        aria-description={[name, levelLabel].filter(Boolean).join(' · ')}
        aria-busy={busy}
        onPointerEnter={() => loadProfiles()}
        onFocus={() => loadProfiles()}
      >
        {busy ? <LoadingSpinner /> : <ModelIcon kind={kind} model={activeModel} />}
        <span className="ui-select-value">
          {name}
          {activeModel?.source === 'custom' && activeModel.vendor && ' · ' + activeModel.vendor}
        </span>
        {levelLabel && <span className="model-picker-effort">· {levelLabel}</span>}
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Content
          className="model-picker-panel"
          side="top"
          align="end"
          sideOffset={sideOffset}
          collisionPadding={8}
          aria-label={props.label}
          onOpenAutoFocus={(event) => {
            event.preventDefault();
            search.current?.focus();
          }}
          onEscapeKeyDown={(event) => {
            if (query) {
              event.preventDefault();
              preview.show();
              setQuery('');
              search.current?.focus();
            }
          }}
          onKeyDownCapture={onKeyDown}
        >
          <div
            className="model-picker-body"
            onPointerLeave={(event) => {
              if (
                !event.currentTarget
                  .querySelector('.model-picker-levels')
                  ?.contains(document.activeElement)
              )
                preview.show();
            }}
            onPointerOver={(event) => {
              if ((event.target as Element).closest('.model-picker-rail, .search-field'))
                preview.show();
            }}
          >
            <ModelPickerRail
              profiles={profiles}
              active={profileId}
              tab={resolvedTab}
              availableProfiles={availableProfiles}
              loading={Boolean(props.directoryLoading)}
              browse={browse}
              preload={(id) => {
                if (id !== UNCONNECTED_OPENCODE_PROFILE_ID) loadCatalog(id);
              }}
              settings={() => settings('runtime')}
            />
            <div className="model-picker-center" data-column="models">
              <UiSearchField
                ref={search}
                ariaLabel={t('desktop.modelPicker.search')}
                placeholder={t('desktop.modelPicker.search')}
                value={query}
                onChange={(value) => {
                  setQuery(value);
                  preview.show();
                }}
              />
              <div className="model-picker-list" key={resolvedTab} onPointerLeave={preview.cancel}>
                {error && (
                  <UiEmptyState
                    size="sm"
                    title={
                      props.directoryError || unavailable
                        ? unavailable?.unavailableReason ||
                          t('desktop.chat.selectedAssistantUnavailable')
                        : t('desktop.chat.modelListUnavailable')
                    }
                  >
                    <button
                      type="button"
                      onClick={() => {
                        if (props.directoryError || unavailable) loadProfiles(true);
                        if (unavailable && !failed.includes(unavailable.profileId))
                          loadCatalog(unavailable.profileId, true);
                        for (const id of failed) loadCatalog(id, true);
                      }}
                    >
                      {t('desktop.modelPicker.retry')}
                    </button>
                    <button type="button" onClick={() => settings('runtime')}>
                      {t('desktop.modelPicker.runtimeSettings')}
                    </button>
                  </UiEmptyState>
                )}
                {loading && (
                  <div
                    className="model-picker-loading"
                    role="status"
                    aria-label={t('desktop.chat.loading')}
                  >
                    <i />
                    <i />
                    <i />
                  </div>
                )}
                {!loading && !error && !items.length && (
                  <UiEmptyState
                    size="sm"
                    title={
                      searching
                        ? t('desktop.modelPicker.noMatch')
                        : resolvedTab === null
                          ? t('desktop.modelPicker.emptyFavorites')
                          : t('desktop.chat.noModels')
                    }
                  >
                    {searching && (
                      <button type="button" onClick={() => setQuery('')}>
                        {t('desktop.memory.clearSearch')}
                      </button>
                    )}
                  </UiEmptyState>
                )}
                {canSwitchToPi && (
                  <button
                    type="button"
                    className="model-picker-more"
                    disabled={busy}
                    onClick={() => {
                      props.onSelectExecution({ profileId: resolvedTab });
                      search.current?.focus();
                    }}
                  >
                    {t('desktop.modelPicker.switchRuntime', { name: 'Pi' })}
                  </button>
                )}
                {sections.map((section) => (
                  <section key={section.key}>
                    <div className="model-picker-heading">
                      <span>{section.label}</span>
                      {section.more > 0 && (
                        <button
                          type="button"
                          className="model-picker-more"
                          aria-expanded={expanded.has(section.key)}
                          onClick={() => {
                            preview.show();
                            const next = new Set(expanded);
                            if (!next.delete(section.key)) next.add(section.key);
                            setExpanded(next);
                          }}
                        >
                          {expanded.has(section.key)
                            ? t('desktop.modelPicker.less')
                            : t('desktop.modelPicker.more', { count: section.more })}
                          <Icon name="chevron" />
                        </button>
                      )}
                    </div>
                    {section.items.map((row) => {
                      const { model, label } = row;
                      const shortcut = enabled.indexOf(row) + 1;
                      const unavailable = model.available === false;
                      const detail = unavailable
                        ? model.unavailableReason || t('desktop.chat.unavailable')
                        : model.consumptionLabel ||
                          model.budgetLabel ||
                          (model.source === 'custom' && model.vendor);
                      return (
                        <div
                          className="model-picker-row"
                          key={row.key}
                          data-selected={row.current}
                          data-preview={!row.current && row.key === preview.key}
                          onPointerOver={(event) => {
                            if (
                              row.key !== target?.key &&
                              document.activeElement?.closest('.model-picker-levels')
                            )
                              search.current?.focus({ preventScroll: true });
                            preview.point(event, row.key);
                          }}
                          onPointerMove={(event) => preview.point(event, row.key)}
                          onFocus={() => preview.show(row.key)}
                        >
                          <button
                            type="button"
                            className="model-picker-choice"
                            aria-pressed={row.current}
                            disabled={unavailable}
                            aria-disabled={busy || unavailable}
                            data-ui-tooltip={
                              unavailable && model.unavailableReason
                                ? model.unavailableReason
                                : undefined
                            }
                            onClick={() => choose(row)}
                          >
                            <ModelIcon model={model} kind={row.kind} />
                            <span>{label}</span>
                            {row.current && <Icon name="check" />}
                            {detail && (
                              <small data-consumption={!!model.consumptionLabel}>{detail}</small>
                            )}
                          </button>
                          {!unavailable && (
                            <button
                              type="button"
                              className="model-picker-star"
                              aria-label={t(
                                row.starred
                                  ? 'desktop.modelPicker.unfavorite'
                                  : 'desktop.modelPicker.favorite',
                                { name: label },
                              )}
                              aria-pressed={row.starred}
                              onClick={() =>
                                favorites.toggle({
                                  ...row.favorite,
                                  kind: row.kind,
                                  name: label,
                                  addedAt: Date.now(),
                                })
                              }
                            >
                              <PickerStar />
                            </button>
                          )}
                          {shortcut > 0 && (
                            <kbd>
                              {(navigator.platform.includes('Mac') ? '⌘' : 'Ctrl+') + shortcut}
                            </kbd>
                          )}
                        </div>
                      );
                    })}
                  </section>
                ))}
              </div>
            </div>
            <ModelPickerLevels
              name={target?.label ?? ''}
              levels={levels}
              busy={busy}
              choose={(model) => target && choose(target, model)}
            />
          </div>
          <div className="model-picker-footer">
            <button type="button" onClick={() => settings('models')}>
              <Icon name="sliders" />
              {t('desktop.chat.modelSettingsMenu')}
            </button>
            {scope === 'goal' && !!resolvedTab && resolvedTab !== profileId && (
              <span className="model-picker-scope">{t('desktop.modelPicker.goalHint')}</span>
            )}
          </div>
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
}
