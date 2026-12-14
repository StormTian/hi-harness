import type { MessageReference, MessageView } from '@hi-harness/contracts';

/** Recover only snapshots already embedded by the early reference composer. No paths leave the server. */
export function messageReferenceMetadata(
  message: Pick<MessageView, 'references' | 'displayText' | 'text'>,
): MessageReference[] | undefined {
  if (message.references !== undefined) return message.references;
  if (!message.displayText || message.displayText === message.text) return undefined;
  const references: MessageReference[] = [];
  for (const line of message.text.split('\n')) {
    if (!line.startsWith('{"source":')) continue;
    let value: Record<string, unknown>;
    try {
      value = JSON.parse(line);
    } catch {
      continue;
    }
    if (
      typeof value.source !== 'string' ||
      typeof value.title !== 'string' ||
      typeof value.path !== 'string' ||
      typeof value.excerpt !== 'string' ||
      typeof value.truncated !== 'boolean'
    )
      continue;
    const id = /\/([a-f0-9]{64})\.txt$/.exec(value.path)?.[1];
    if (!id) continue;
    references.push({
      id,
      sourceId: 'legacy:' + value.source,
      sourceLabel: value.source,
      title: value.title,
    });
  }
  if (!references.length || references.length > 4) return undefined;
  const footer = references.map((ref) => `引用 ${ref.sourceLabel} · ${ref.title}`).join('\n');
  return message.displayText === footer || message.displayText.endsWith('\n' + footer)
    ? references
    : undefined;
}
