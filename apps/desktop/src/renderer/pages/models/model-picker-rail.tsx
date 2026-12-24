import { useState } from 'react';
import type { ChatProfile, RuntimeModel } from '@hi-harness/contracts';
import { Icon } from '../../ui/components.js';
import { LoadingSpinner } from '../../ui/loading.js';
import { t } from '../../i18n/locale.js';
import { harnessLabels, runtimeIcons } from '../harnesses/runtime-labels.js';

export function runtimeLabel(kind: string) {
  return Object.hasOwn(harnessLabels, kind)
    ? harnessLabels[kind as keyof typeof harnessLabels]
    : kind;
}
export function PickerStar() {
  return (
    <svg aria-hidden="true" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.3">
      <path d="M7.53 1.47a.52.52 0 0 1 .94 0l1.94 3.94 4.35.63a.52.52 0 0 1 .29.89l-3.15 3.06.75 4.33a.52.52 0 0 1-.76.55L8 12.83l-3.89 2.04a.52.52 0 0 1-.76-.55l.75-4.33L.95 6.93a.52.52 0 0 1 .29-.89l4.35-.63Z" />
    </svg>
  );
}

export function ModelIcon({ kind, model }: { kind: string; model?: RuntimeModel | undefined }) {
  const company = model?.catalogSource?.id === 'COMPANY';
  const image =
    model?.iconUrl ??
    (!company && (!model || model.source === 'native') && Object.hasOwn(runtimeIcons, kind)
      ? runtimeIcons[kind as keyof typeof runtimeIcons]
      : undefined);
  const [failed, setFailed] = useState<string>();
  return image && failed !== image ? (
    <img
      className="model-picker-icon"
      src={image}
      alt=""
      referrerPolicy="no-referrer"
      onError={() => setFailed(image)}
    />
  ) : company ? (
    <svg
      aria-hidden="true"
      data-icon="company"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeLinecap="round"
      strokeWidth="1.35"
    >
      <path d="M1.2 14.2h13.6m-12 0V2.8a1 1 0 0 1 1-1h6a1 1 0 0 1 1 1v11.4M11 6h2a1 1 0 0 1 1 1v7M5.7 5h.15m2.1 0h.15M5.7 8h.15m2.1 0h.15M6.8 14v-2.6" />
    </svg>
  ) : (
    <Icon name="chip" />
  );
}

export function ModelPickerRail({
  profiles,
  active,
  tab,
  availableProfiles,
  loading = false,
  browse,
  preload,
  settings,
}: {
  profiles: ChatProfile[];
  active: string;
  tab: string | null;
  availableProfiles: readonly { profileId: string }[];
  loading?: boolean;
  browse(id: string | null): void;
  preload?(id: string): void;
  settings(): void;
}) {
  return (
    <div className="model-picker-rail" data-column="rail">
      <span className="model-picker-favorites">
        <button
          type="button"
          aria-label={t('desktop.modelPicker.favorites')}
          data-ui-tooltip={t('desktop.modelPicker.favorites')}
          aria-pressed={tab === null}
          onClick={() => browse(null)}
        >
          <PickerStar />
        </button>
      </span>
      {profiles.map(({ profileId, kind }) => {
        const current = profileId === active;
        const locked = !current && !availableProfiles.some((p) => p.profileId === profileId);
        const name =
          runtimeLabel(kind) +
          (profiles.some((p) => p.kind === kind && p.profileId !== profileId)
            ? ' · ' + profileId
            : '');
        const hint = locked ? t('desktop.modelPicker.historyLocked') : name;
        return (
          <span key={profileId} data-ui-tooltip={hint}>
            <button
              type="button"
              aria-label={name}
              aria-description={hint}
              aria-pressed={tab === profileId}
              data-kind={kind}
              aria-current={current}
              aria-disabled={locked}
              disabled={locked}
              onPointerEnter={() => !locked && preload?.(profileId)}
              onClick={() => browse(profileId)}
            >
              <ModelIcon kind={kind} />
            </button>
          </span>
        );
      })}
      {loading && (
        <span
          className="model-picker-rail-loading"
          role="status"
          aria-label={t('desktop.chat.loading')}
        >
          <LoadingSpinner />
        </span>
      )}
      <span className="model-picker-add">
        <button
          type="button"
          aria-label={t('desktop.modelPicker.addRuntime')}
          data-ui-tooltip={t('desktop.modelPicker.addRuntime')}
          onClick={settings}
        >
          <Icon name="plus" />
        </button>
      </span>
    </div>
  );
}
