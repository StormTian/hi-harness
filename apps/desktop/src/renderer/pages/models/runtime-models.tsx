import { FeedbackToast } from '../../ui/result-toast.js';
import { useEffect, useState } from 'react';
import type { RuntimeModel, RuntimeModelSelection } from '@hi-harness/contracts';
import { client } from '../../host/chat-client.js';
import { LoadingLabel } from '../../ui/loading.js';
import { t } from '../../i18n/locale.js';

import { modelKey, modelSourceLabel } from './model-catalog.js';

export function RuntimeModelList({
  profileId,
  revision,
  showProfileName,
  current,
  selected,
  showUnlistedSelection,
  showSavedConfigurations = false,
}: {
  profileId: string;
  revision: number;
  showProfileName: boolean;
  current: boolean;
  selected: RuntimeModelSelection | undefined;
  showUnlistedSelection: boolean;
  showSavedConfigurations?: boolean;
}) {
  const [result, setResult] = useState<{ models: RuntimeModel[]; catalogUnavailable?: true }>();
  useEffect(() => {
    let active = true;
    client.models(profileId).then(
      (items) => {
        if (active) setResult({ models: items });
      },
      async () => {
        if (!active) return;
        if (!showSavedConfigurations) {
          setResult({ models: [], catalogUnavailable: true });
          return;
        }
        try {
          const saved = await client.modelConfigurations();
          if (active)
            setResult({
              catalogUnavailable: true,
              models: saved.map((item) => ({
                id: item.model,
                configurationId: item.id,
                name: item.name,
                source: 'custom',
              })),
            });
        } catch {
          if (active) setResult({ models: [], catalogUnavailable: true });
        }
      },
    );
    return () => {
      active = false;
    };
  }, [profileId, revision, showSavedConfigurations]);

  const models = result?.models;
  const selectedKey = selected && modelKey(selected);
  const selectedModel = models?.find((model) => modelKey(model) === selectedKey);
  const inUse = <span className="runtime-model-in-use">{t('settings.runtimeModels.inUse')}</span>;
  return (
    <div className="runtime-model-group">
      {showProfileName && <h4>{profileId}</h4>}
      {showUnlistedSelection && selected && !selectedModel && (
        <div className="runtime-model-item">
          <span>{selected.id}</span>
          {inUse}
        </div>
      )}
      {models === undefined ? (
        <div role="status">
          <LoadingLabel>{t('settings.harnessSettings.loading')}</LoadingLabel>
        </div>
      ) : result?.catalogUnavailable ? (
        <FeedbackToast blocking>
          {t(
            models.length
              ? 'settings.runtimeModels.showingSavedConfigurations'
              : 'desktop.chat.modelListUnavailable',
          )}
        </FeedbackToast>
      ) : models.length === 0 ? (
        <p>{t('settings.runtimeModels.empty')}</p>
      ) : null}
      {models && models.length > 0 && (
        <ul className="runtime-model-list">
          {(selectedModel
            ? [selectedModel, ...models.filter((m) => m !== selectedModel)]
            : models
          ).map((model) => {
            return (
              <li className="runtime-model-item" key={modelKey(model)}>
                <div>
                  <span className="runtime-model-name" data-ui-tooltip={model.id}>
                    {model.name}
                  </span>
                  <small className="runtime-model-source">{modelSourceLabel(model)}</small>
                  {model.available === false && (
                    <small className="runtime-model-reason">
                      {model.unavailableReason || t('desktop.chat.unavailable')}
                    </small>
                  )}
                </div>
                {model === selectedModel && inUse}
              </li>
            );
          })}
        </ul>
      )}
      {current && !(showUnlistedSelection ? selected : selectedModel) && !!models?.length && (
        <p>{t('settings.runtimeModels.noSelection')}</p>
      )}
    </div>
  );
}
