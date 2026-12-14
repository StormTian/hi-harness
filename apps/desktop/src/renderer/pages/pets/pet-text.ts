import type { PetCatalogItem } from '@hi-harness/contracts';
import { localizePluginDisplay } from '@hi-harness/plugin-sdk/browser';
import { desktopLanguage } from '../../i18n/locale.js';

export function petText(
  item: Pick<PetCatalogItem, 'name' | 'description' | 'localization' | 'translations'>,
  language: string = desktopLanguage(),
) {
  if (item.localization) return localizePluginDisplay(item, language);
  if (item.translations) {
    const tags = new Map(
      Object.entries(item.translations).map(([tag, text]) => [tag.toLowerCase(), text]),
    );
    const parts = language.toLowerCase().split('-');
    while (parts.length) {
      const match = tags.get(parts.join('-'));
      if (match)
        return {
          name: match.name.trim() || item.name,
          description: match.description?.trim() || item.description,
        };
      parts.pop();
    }
  }
  return item;
}
