import { t } from '../../i18n/locale.js';

/** Localized label for the collapsed memory-usage disclosure trigger. */
export function recalledMemoryTriggerLabel(count: number): string {
  return count === 1
    ? t('desktop.chat.recalledMemories.one')
    : t('desktop.chat.recalledMemories.many', { count });
}

/** Localized source label for a recalled memory entry. */
export function recalledMemorySourceLabel(source: string): string {
  if (source === 'local' || source === 'pa') return t('desktop.chat.recalledMemories.sourceLocal');
  if (source === 'remote') return t('desktop.chat.recalledMemories.sourceRemote');
  return source;
}

const isoDate = /^\d{4}-\d{2}-\d{2}$/;

/** Localized relative age for a memory's YYYY-MM-DD date relative to the reply's local day. */
export function recalledMemoryAge(occurredAt: string | undefined, referenceTime: string): string {
  if (!occurredAt) return '';
  if (!isoDate.test(occurredAt)) return occurredAt;
  const referenceDate = new Date(referenceTime);
  if (Number.isNaN(referenceDate.getTime())) return occurredAt;
  const localDay = referenceDate.toLocaleDateString('en-CA');
  const refMs = Date.parse(`${localDay}T00:00:00Z`);
  const itemMs = Date.parse(`${occurredAt}T00:00:00Z`);
  if (!Number.isFinite(refMs) || !Number.isFinite(itemMs)) return occurredAt;
  const days = Math.round((refMs - itemMs) / 86_400_000);
  if (days <= 0) return t('desktop.chat.recalledMemories.today');
  if (days === 1) return t('desktop.chat.recalledMemories.yesterday');
  if (days < 7) return t('desktop.chat.recalledMemories.daysAgo', { count: days });
  if (days < 30) {
    const weeks = Math.max(1, Math.round(days / 7));
    return weeks === 1
      ? t('desktop.chat.recalledMemories.weekAgo')
      : t('desktop.chat.recalledMemories.weeksAgo', { count: weeks });
  }
  if (days < 365) {
    const months = Math.max(1, Math.round(days / 30));
    return months === 1
      ? t('desktop.chat.recalledMemories.monthAgo')
      : t('desktop.chat.recalledMemories.monthsAgo', { count: months });
  }
  const years = Math.max(1, Math.floor(days / 365));
  return years === 1
    ? t('desktop.chat.recalledMemories.yearAgo')
    : t('desktop.chat.recalledMemories.yearsAgo', { count: years });
}
