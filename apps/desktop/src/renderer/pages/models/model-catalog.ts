import { t } from '../../i18n/locale.js';
import type { RuntimeModel, RuntimeModelSelection } from '@hi-harness/contracts';

export const modelKey = (model: RuntimeModelSelection) =>
  model.configurationId ??
  JSON.stringify([
    model.accountProviderId ?? null,
    model.provider ?? null,
    model.id,
    ...(model.reasoningEffort ? [model.reasoningEffort] : []),
  ]);

const effortKeys = {
  default: 'desktop.modelPicker.effort.default',
  off: 'desktop.modelPicker.effort.off',
  none: 'desktop.modelPicker.effort.none',
  minimal: 'desktop.modelPicker.effort.minimal',
  low: 'desktop.modelPicker.effort.low',
  medium: 'desktop.modelPicker.effort.medium',
  high: 'desktop.modelPicker.effort.high',
  xhigh: 'desktop.modelPicker.effort.xhigh',
  max: 'desktop.modelPicker.effort.max',
  ultra: 'desktop.modelPicker.effort.ultra',
} as const;

function effortLabel(level: string) {
  return Object.hasOwn(effortKeys, level) ? t(effortKeys[level as keyof typeof effortKeys]) : level;
}

export function runtimeModelChoices(
  models: readonly RuntimeModel[],
  kind?: import('@hi-harness/contracts').RuntimeKind,
): RuntimeModel[] {
  // ACP exposes each Antigravity effort as a distinct model ID. Group only IDs
  // actually returned by the runtime and keep each ID as the execution identity.
  const variants = new Map<string, Set<string>>();
  const variant = (model: RuntimeModel) => {
    if (kind !== 'antigravity' || model.source !== 'native' || model.reasoningEfforts?.length)
      return undefined;
    const name =
      /^(.+?)\s+\((Off|None|Minimal|Low|Medium|High|XHigh|Extra\s+High|Max|Ultra)\)$/i.exec(
        model.name,
      );
    const id = /^(.+)-(off|none|minimal|low|medium|high|xhigh|max|ultra)$/i.exec(model.id);
    const level =
      name?.[2]?.toLowerCase().replace(/\s+/g, '') === 'extrahigh'
        ? 'xhigh'
        : name?.[2]?.toLowerCase();
    if (!name || !id || level !== id[2]!.toLowerCase()) return undefined;
    const key = JSON.stringify([
      model.source,
      model.accountProviderId,
      model.catalogSource?.id,
      id[1],
      name[1],
    ]);
    return { baseId: id[1]!, label: name[1]!, level, key };
  };
  for (const model of models) {
    const entry = variant(model);
    if (entry) {
      const ids = variants.get(entry.key) ?? new Set<string>();
      ids.add(modelKey(model));
      variants.set(entry.key, ids);
    }
  }
  return models.flatMap((original) => {
    const entry = variant(original);
    const model =
      entry && (variants.get(entry.key)?.size ?? 0) > 1
        ? {
            ...original,
            groupKey: `antigravity:${entry.key}`,
            groupLabel: entry.label,
            levelKey: entry.level,
            levelLabel: effortLabel(entry.level),
          }
        : original;
    if (!model.reasoningEfforts?.length) return [model];
    const group = {
      groupKey: model.groupKey ?? modelKey(model),
      groupLabel: model.groupLabel ?? model.name,
    };
    const choices = model.reasoningEfforts.map((level) => ({
      ...model,
      ...group,
      reasoningEffort: level,
      levelKey: level,
      levelLabel: effortLabel(level),
      name: `${model.name} · ${effortLabel(level)}`,
    }));
    return model.reasoningEfforts.includes(model.defaultReasoningEffort ?? '')
      ? choices
      : [
          { ...model, ...group, levelKey: 'default', levelLabel: effortLabel('default') },
          ...choices,
        ];
  });
}

export function currentModelChoice(
  choices: readonly RuntimeModel[],
  current?: RuntimeModelSelection,
) {
  if (!current) return undefined;
  const key = modelKey(current);
  return (
    choices.find((m) => modelKey(m) === key) ??
    choices.find(
      ({ reasoningEffort, ...base }) =>
        !!reasoningEffort &&
        reasoningEffort === base.defaultReasoningEffort &&
        modelKey(base) === key,
    )
  );
}

export function modelSourceLabel(model: RuntimeModel) {
  if (model.source === 'native' && model.sourceName) return model.sourceName;
  if (model.source === 'native') return t('desktop.chat.nativeRuntimeModel');
  if (model.configurationId && !model.accountProviderId) return t('desktop.chat.customService');
  return model.sourceName ?? t('desktop.chat.customService');
}

export interface ModelCatalog {
  profileId: string;
  items: RuntimeModel[];
  error?: string;
}
