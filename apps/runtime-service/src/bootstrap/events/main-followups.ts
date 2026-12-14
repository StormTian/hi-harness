import type { Event, ReceivedEvent, RequestContext } from '@hi-harness/contracts';
import type { ConversationContextPort } from '@hi-harness/conversations';
import { tokenizeMemoryText } from '@hi-harness/memory';
import type { MemoryService } from '@hi-harness/memory/generation';
import { createPromptService } from '@hi-harness/prompts';

export type ReadFollowupSources = MemoryService['recentFollowupSources'];
type RelatedInput = {
  request_id: string;
  createdAt: string;
  text: string;
  messageId?: string;
  memoryId?: string;
  checkScope?: string;
};
const horizon = 14 * 24 * 60 * 60 * 1000;

// Only body values describe new information. Repeated JSON keys, client details and
// source-provided conversation history must not manufacture a match.
function bodyText(body: Event['body']): string {
  let text = '';
  function collect(value: Event['body']) {
    if (typeof value === 'string') text += value.slice(0, 4096 - text.length) + '\n';
    else if (value && typeof value === 'object') {
      for (const part of Object.values(value)) {
        if (text.length >= 4096) break;
        collect(part);
      }
    }
  }
  collect(body);
  return text.trim();
}

function features(text: string) {
  const terms = tokenizeMemoryText(text);
  const identifiers = new Set(
    [...text.normalize('NFKC').matchAll(/(?<!\w)[A-Z]{3,10}(?!\w)/g)].map((m) =>
      m[0].toLowerCase(),
    ),
  );
  for (const term of terms)
    if (term.length >= 4 && /[a-z]/.test(term) && /\d/.test(term)) identifiers.add(term);
  return {
    identifiers,
    words: terms.filter((t) => /^\p{L}{5,}$/u.test(t)),
    pairs: terms.filter((t) => /^\p{Script=Han}{2}$/u.test(t)),
  };
}

/** A shortlist, never a decision to notify. One exact code, two words or three Han bigrams. */
export async function relatedMainInputs(
  read: ReadFollowupSources,
  context: RequestContext,
  conversationId: string,
  received: readonly ReceivedEvent[],
): Promise<RelatedInput[]> {
  const events = received.filter(
    ({ event }) =>
      event.client.app !== 'hh.scheduler' &&
      event.request_id.length <= 160 &&
      (!event.target ||
        (event.target.type === 'main_session' && event.target.id === conversationId)),
  );
  if (!events.length) return [];
  const since = Date.now() - horizon;
  const inputs = (await read(context, conversationId))
    .filter(
      ({ createdAt, text }) => Date.parse(createdAt) >= since && Array.from(text).length <= 160,
    )
    .map(({ sourceId, memoryId, checkScope, createdAt, text }) => ({
      checkScope,
      sourceId,
      memoryId,
      createdAt,
      text,
      ...features(checkScope ? checkScope + ' ' + text : text),
    }));
  if (!inputs.length) return [];

  const best = new Map<string, { score: number; input: RelatedInput }>();
  for (const { event } of events) {
    const body = bodyText(event.decision_preview?.body ?? event.body);
    const terms = new Set(tokenizeMemoryText(body));
    const normalized = body.normalize('NFKC').toLowerCase();
    const before = Date.parse(event.timestamp);
    for (const input of inputs) {
      const { sourceId, memoryId, checkScope, text, createdAt } = input;
      const { identifiers, words, pairs } = input;
      if (Date.parse(createdAt) >= before) continue;
      if (checkScope) {
        const scope = checkScope.normalize('NFKC').toLowerCase();
        if (/^[a-z0-9]+$/.test(scope) ? !terms.has(scope) : !normalized.includes(scope)) continue;
      }
      const matchedCode = [...identifiers].some((id) => terms.has(id));
      if (!matchedCode && [...identifiers].some((id) => /\d/.test(id))) continue;
      const score =
        (matchedCode ? 6 : 0) +
        3 * words.filter((term) => terms.has(term)).length +
        2 * pairs.filter((term) => terms.has(term)).length;
      if (score < 6 || score <= (best.get(text)?.score ?? 0)) continue;
      best.set(text, {
        score,
        input: {
          request_id: event.request_id,
          createdAt,
          text,
          ...(sourceId.startsWith('message:')
            ? { messageId: sourceId.slice('message:'.length) }
            : {}),
          ...(checkScope ? { checkScope } : memoryId ? { memoryId } : {}),
        },
      });
    }
  }
  return [...best.values()]
    .sort((a, b) => b.score - a.score)
    .slice(0, 2)
    .map(({ input }) => input);
}

/** Recheck the delivered originals and current evidence instead of persisting a second copy. */
export async function mainEventFollowup(
  read: ReadFollowupSources,
  context: RequestContext,
  input: Parameters<ConversationContextPort['compile']>[1],
) {
  if (!input.eventBatch || input.background || (input.conversation.purpose ?? 'main') !== 'main')
    return;
  const actions = input.eventBatch.events.filter(
    ({ decision_result }) => decision_result.tag === 'do',
  );
  const related = await relatedMainInputs(
    read,
    context,
    input.conversation.conversationId,
    actions,
  );
  if (!related.length) return;
  const prompts = createPromptService();
  const checks = related.some((item) => item.checkScope)
    ? await prompts.render({ id: 'conversation.event-checks', version: '1.0.0', variables: {} })
    : undefined;
  const reminder = await prompts.render({
    id: 'conversation.event-followups',
    version: '1.1.0',
    variables: {
      checks: checks?.text.trim() ?? '',
      evidence: JSON.stringify(related).replaceAll('<', '\\u003c').replaceAll('>', '\\u003e'),
    },
  });
  const query = actions
    .filter(({ event }) => related.some((match) => match.request_id === event.request_id))
    .map(({ event }) => bodyText(event.body))
    .join('\n');
  return { query, reminder: '<system-reminder>\n' + reminder.text.trim() + '\n</system-reminder>' };
}
