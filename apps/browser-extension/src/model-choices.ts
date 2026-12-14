import type { RuntimeModel, RuntimeModelSelection } from '@hi-harness/contracts/model';

export const runtimeModelKey = (model: RuntimeModelSelection) =>
  model.configurationId ??
  JSON.stringify([
    model.accountProviderId ?? null,
    model.provider ?? null,
    model.id,
    ...(model.reasoningEffort ? [model.reasoningEffort] : []),
  ]);

/** Turn native levels into the same selectable rows as provider-supplied model variants. */
export function runtimeModelChoices(
  models: readonly RuntimeModel[],
  label: (level: string) => string,
): RuntimeModel[] {
  return models.flatMap((model) => {
    if (!model.reasoningEfforts?.length) return [model];
    const group = {
      groupKey: model.groupKey ?? runtimeModelKey(model),
      groupLabel: model.groupLabel ?? model.name,
    };
    const choices = model.reasoningEfforts.map((level) => ({
      ...model,
      ...group,
      reasoningEffort: level,
      levelKey: level,
      levelLabel: label(level),
      name: model.name + ' · ' + label(level),
    }));
    return model.reasoningEfforts.includes(model.defaultReasoningEffort ?? '')
      ? choices
      : [{ ...model, ...group, levelKey: 'default', levelLabel: label('default') }, ...choices];
  });
}

export function currentModelChoice(
  choices: readonly RuntimeModel[],
  current?: RuntimeModelSelection,
) {
  if (!current) return;
  const key = runtimeModelKey(current);
  return (
    choices.find((m) => runtimeModelKey(m) === key) ??
    choices.find(
      ({ reasoningEffort, ...base }) =>
        !!reasoningEffort &&
        reasoningEffort === base.defaultReasoningEffort &&
        runtimeModelKey(base) === key,
    )
  );
}
