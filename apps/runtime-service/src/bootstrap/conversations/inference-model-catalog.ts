import type {
  OutputReviewModel,
  OutputReviewModelOption,
  OutputService,
  RuntimeModel,
} from '@hi-harness/contracts';
import { createSidechatTitleSettings, type createRuntimeModelSettings } from '@hi-harness/runtime';
import type { StorageService } from '@hi-harness/storage';

export function modelSettingsRoutes(
  storage: StorageService,
  models?: ReturnType<typeof createRuntimeModelSettings>,
  outputReviewModels: OutputService['reviewModels'] = (context) =>
    inferenceModelCatalog(models?.inferenceModelCatalogs(context) ?? []),
) {
  return {
    outputReviewModels,
    sidechatTitleSettings: createSidechatTitleSettings(storage, outputReviewModels),
  };
}

export async function inferenceModelCatalog(
  sources: readonly Promise<readonly RuntimeModel[]>[],
  profileId?: string,
  automatic = false,
) {
  // Leave time for inference when catalog discovery shares the 15-second review deadline.
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = automatic
    ? new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('catalog_timeout')), 2500);
      })
    : undefined;
  const results = await Promise.allSettled(
    sources.map((source) => (timeout ? Promise.race([source, timeout]) : source)),
  ).finally(() => clearTimeout(timer));
  const choices: OutputReviewModelOption[] = [];
  let incomplete = false;
  for (const result of results) {
    if (result.status === 'rejected') {
      incomplete = true;
      continue;
    }
    for (const m of result.value) {
      if (m.available === false) continue;
      let selection: OutputReviewModel;
      if (m.configurationId) selection = { model: m.id, configurationId: m.configurationId };
      else if (m.accountProviderId)
        selection = { model: m.id, accountProviderId: m.accountProviderId };
      else if (profileId)
        selection = { model: m.id, profileId, ...(m.provider ? { provider: m.provider } : {}) };
      else continue;
      choices.push({
        selection,
        label: [m.name, m.sourceName ?? ('profileId' in selection ? profileId : undefined)]
          .filter(Boolean)
          .join(' · '),
      });
    }
  }
  return { options: choices, incomplete };
}
