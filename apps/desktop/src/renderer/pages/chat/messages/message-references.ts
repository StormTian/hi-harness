import { t } from '../../../i18n/locale.js';
import type { ChatMessage, SessionReferenceSource } from '@hi-harness/contracts';

/** Strip only the reference footer written by the composer; preserve the user's message. */
export function messageReferences(
  message: Pick<ChatMessage, 'text' | 'references'>,
  sources: readonly SessionReferenceSource[],
) {
  const references = (message.references ?? []).map((ref) => ({
    ...ref,
    iconUrl:
      ref.iconUrl ??
      sources.find((source) => source.id === ref.sourceId || source.label === ref.sourceLabel)
        ?.iconUrl,
  }));
  const footer = references.map((ref) => `引用 ${ref.sourceLabel} · ${ref.title}`).join('\n');
  const text =
    footer && message.text === footer
      ? ''
      : footer && message.text.endsWith('\n' + footer)
        ? message.text.slice(0, -footer.length - 1)
        : message.text;
  return { text, references };
}

export function referenceDisplayTitle(title: string) {
  return title.trim() ? title : t('desktop.referenceChips.untitled');
}
