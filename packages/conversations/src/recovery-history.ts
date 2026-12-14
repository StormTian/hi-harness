import type { MessageView } from '@hi-harness/contracts';

export const recoveryMessageLimit = 10_000;

/** Pending inputs and the current trigger are delivered separately from restored history. */
export async function recoveryHistory(
  pages: AsyncIterable<MessageView[]>,
  eligible: (message: MessageView) => boolean,
  triggerId: string,
  acceptedThroughSeq?: number,
) {
  const messages: MessageView[] = [];
  let historical = 0;
  let sawTrigger = false;
  let truncated = false;
  history: for await (const rows of pages) {
    for (let i = rows.length - 1; i >= 0; i--) {
      const m = rows[i]!;
      if (!eligible(m)) continue;
      const pending =
        !m.steering &&
        m.seq > (acceptedThroughSeq ?? 0) &&
        (m.origin ||
          (acceptedThroughSeq !== undefined && m.role === 'user') ||
          ['event:', 'goal:', 'session:'].some((prefix) => m.sourceRef?.startsWith(prefix)));
      if (m.messageId !== triggerId && !pending && ++historical > recoveryMessageLimit) {
        truncated = true;
        // Earlier rows at or below the watermark cannot contain a pending input.
        if (m.seq <= (acceptedThroughSeq ?? 0) && sawTrigger) break history;
        continue;
      }
      if (m.messageId === triggerId) sawTrigger = true;
      messages.push(m);
    }
  }
  return { messages: messages.reverse(), truncated };
}
