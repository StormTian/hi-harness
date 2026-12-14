import type { RuntimeModel } from '@hi-harness/contracts';
import { t } from '../../i18n/locale.js';
import { modelKey, modelSourceLabel } from './model-catalog.js';

export interface PickerGroup {
  id: string;
  models: RuntimeModel[];
}
interface PickerSource {
  id: string;
  label: string;
  order: number;
  groups: Map<string, PickerGroup>;
}

const levels = [
  'default',
  'off',
  'none',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
  'ultra',
];

export function pickerSourceId(model: RuntimeModel) {
  return JSON.stringify([model.source, model.accountProviderId, model.catalogSource?.id]);
}

export function pickerSources(models: readonly RuntimeModel[], nativeLabel: string) {
  const sources = new Map<string, PickerSource>();
  const seen = new Set<string>();
  for (const model of models) {
    // The execution API addresses a model by this identity. Repeated IDs cannot select separate levels.
    const key = modelKey(model);
    if (seen.has(key)) continue;
    seen.add(key);
    const category = model.catalogSource;
    const id = pickerSourceId(model);
    let source = sources.get(id);
    if (!source) {
      const label =
        category?.label ??
        (category?.id === 'COMPANY' ? t('desktop.modelPicker.company') : category?.id) ??
        (model.source === 'native' ? nativeLabel : modelSourceLabel(model));
      source = {
        id,
        label,
        order: category?.order ?? (category ? Number.MAX_SAFE_INTEGER : Infinity),
        groups: new Map(),
      };
      sources.set(id, source);
    }
    const groupId = model.groupKey ?? key;
    const group = source.groups.get(groupId) ?? { id: groupId, models: [] };
    group.models.push(model);
    source.groups.set(groupId, group);
  }
  const rank = (m: RuntimeModel) => {
    const index = levels.indexOf(m.levelKey ?? 'default');
    return index < 0 ? levels.length : index;
  };
  for (const source of sources.values())
    for (const group of source.groups.values()) group.models.sort((a, b) => rank(a) - rank(b));
  const ordered = [...sources.values()].sort((a, b) => a.order - b.order);
  const native = sources.get(JSON.stringify(['native', null, null]));
  if (native && ordered.some((s) => s !== native && s.label === native.label)) {
    native.label = t('desktop.modelPicker.nativeSource', { name: native.label });
  }
  return ordered;
}
