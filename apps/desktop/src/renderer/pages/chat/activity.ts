import { t } from '../../i18n/locale.js';
import type { EventRecord } from '@hi-harness/contracts';

export function compareEvents(a: EventRecord, b: EventRecord): number {
  return (
    Date.parse(b.received.event.timestamp) - Date.parse(a.received.event.timestamp) ||
    b.eventId.localeCompare(a.eventId)
  );
}

export const decisionLabels = {
  get do() {
    return t('settings.activity.handedToSession');
  },
  get wait() {
    return t('settings.activity.waitForMoreInformation');
  },
  get record() {
    return t('settings.activity.recorded');
  },
  get trash() {
    return t('settings.activity.ignored');
  },
};
export const needsReceiptReview = (event: EventRecord) =>
  event.delivery?.status === 'pending' && event.delivery.reason === 'legacy_receipt_unconfirmed';
export function eventState(event: EventRecord, decisionReady: boolean) {
  if (needsReceiptReview(event)) return t('settings.activity.previousResultNeedsReview');
  if (event.expiredAt) {
    if (event.evaluation?.decisions.some((decision) => decision.tag === 'do'))
      return event.delivery?.status === 'accepted'
        ? t('settings.activity.handedToSessionOtherDecisions')
        : t('settings.activity.sessionSelectedOtherDecisionsExpired');
    return t('settings.activity.expired');
  }
  if (!event.evaluation)
    return decisionReady
      ? t('settings.activity.waitingForDecision')
      : t('settings.activity.collected');
  if (event.evaluation.status === 'discarded')
    return t('settings.activity.skippedBecauseContentExceededThe');
  if (event.evaluation.status === 'pending')
    return event.evaluation.reason === 'input_too_large'
      ? t('settings.activity.contentExceededTheDecisionLimit')
      : t('settings.activity.decisionPendingRetry');
  const decisions = event.evaluation.decisions;
  if (decisions.some((decision) => decision.tag === 'do')) {
    if (event.delivery?.status === 'accepted') return t('settings.activity.handedToSession');
    return event.delivery?.status === 'pending'
      ? t('settings.activity.handoffUnconfirmed')
      : t('settings.activity.waitingForHandoff');
  }
  if (decisions.some((decision) => decision.tag === 'wait'))
    return t('settings.activity.waitForMoreInformation');
  if (event.memoryDecision?.tag === 'record') return t('settings.activity.memoryCandidate');
  if (decisions.length && decisions.every(({ tag }) => tag === 'trash'))
    return t('settings.activity.ignored');
  return t('settings.activity.recorded');
}

// Native dictionaries may return the same event's keys in a different order on each refresh.
export function webhookJson(body: EventRecord['received']['event']['body'], indent?: number) {
  return JSON.stringify(
    body,
    (_key, value) =>
      value && typeof value === 'object' && !Array.isArray(value)
        ? Object.fromEntries(
            Object.keys(value)
              .sort()
              .map((key) => [key, value[key]]),
          )
        : value,
    indent,
  );
}

export function eventContent(record: EventRecord) {
  const body = record.received.event.body;
  if (record.received.event.client.detail.plugin_id === 'webhook') {
    const fields = body && typeof body === 'object' && !Array.isArray(body) ? body : {};
    const heading = typeof fields.title === 'string' ? fields.title.trim() : '';
    const text = typeof fields.text === 'string' && fields.text.trim() ? fields.text : '';
    const preview = heading || text || webhookJson(body);
    return {
      title: preview.length > 120 ? preview.slice(0, 119) + '…' : preview,
      text,
      sender: '',
      webhook: true,
      heading,
    };
  }
  if (typeof body === 'string') {
    const [title, ...lines] = body.split('\n');
    return {
      title: title || t('settings.activity.newMessage'),
      text: lines.join('\n').trim() || body,
      sender: '',
    };
  }
  if (!body || typeof body !== 'object' || Array.isArray(body))
    return { title: t('settings.activity.newMessage'), text: '', sender: '' };
  const field = (name: string) => (typeof body[name] === 'string' ? body[name] : '');
  if (Array.isArray(body.messages) && body.messages.length > 0) {
    const messages = body.messages.flatMap((message) => {
      if (!message || typeof message !== 'object' || Array.isArray(message)) return [];
      const sender = message.sender;
      let name = typeof sender === 'string' ? sender : '';
      if (sender && typeof sender === 'object' && !Array.isArray(sender)) {
        name =
          sender.relation === 'self'
            ? t('settings.activity.me')
            : typeof sender.name === 'string'
              ? sender.name
              : typeof sender.id === 'string'
                ? sender.id
                : '';
      }
      return [
        {
          sender: name,
          sentAt: typeof message.sentAt === 'string' ? message.sentAt : '',
          text: typeof message.text === 'string' ? message.text : '',
        },
      ];
    });
    if (messages.length > 0)
      return {
        title: field('subject') || field('title') || t('settings.activity.newMessage'),
        text: messages
          .map((message) => message.text)
          .filter(Boolean)
          .join('\n'),
        sender: field('from') || field('subtitle'),
        messages,
      };
  }
  let text = field('text');
  if (!text && field('html')) {
    const document = new DOMParser().parseFromString(field('html'), 'text/html');
    document.querySelectorAll('script, style').forEach((element) => element.remove());
    text = document.body.textContent?.trim() ?? '';
  }
  text ||= field('snippet');
  return {
    title: field('subject') || field('title') || t('settings.activity.newMessage'),
    text,
    sender: field('from') || field('subtitle'),
  };
}
