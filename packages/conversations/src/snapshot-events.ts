import type { ChatSnapshot, ConversationRunDetail, RuntimeEvent } from '@hi-harness/contracts';

const tailSize = 100;
const previewLimit = 512;

function preview(text: string) {
  let end = previewLimit - 1;
  const last = text.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end--;
  return text.slice(0, end) + '…';
}

function parseTrace(text: string) {
  try {
    return JSON.parse(text);
  } catch {
    // Runtime traces can be plain text or already truncated.
    return undefined;
  }
}

function projectEvent(event: RuntimeEvent): RuntimeEvent {
  if (event.type === 'tool_started' && event.input && event.input.length > previewLimit) {
    // Compatibility shim: preserve desktop skill-name diagnostics when truncating large inputs.
    const name = event.name === 'skill' && parseTrace(event.input)?.name;
    const input =
      typeof name === 'string' && /^[a-zA-Z0-9._-]{1,128}$/.test(name)
        ? JSON.stringify({ name })
        : preview(event.input);
    return { ...event, input };
  }
  if (event.type !== 'tool_completed') return event;
  const { result, output, ...step } = event;
  if (output === undefined) return step;
  if (output.length <= previewLimit) return { ...step, output };
  // Compatibility shim: preserve legacy E_EXTENSION_BUSY hints embedded in tool error outputs.
  if (event.failed && parseTrace(output)?.details?.error === 'E_EXTENSION_BUSY')
    return { ...step, output: JSON.stringify({ details: { error: 'E_EXTENSION_BUSY' } }) };
  return { ...step, output: preview(output) };
}

export function snapshotEvents(detail?: ConversationRunDetail): ChatSnapshot['events'] {
  if (!detail) return [];
  const { events, run } = detail;
  const older = new Map<string, RuntimeEvent>();
  const start = Math.max(0, events.length - tailSize);
  if (start > 0) {
    // Keep older prompts only if no later event (including the tail) resolved them.
    for (let index = 0; index < events.length; index++) {
      const event = events[index]!;
      let key: string;
      switch (event.type) {
        case 'text': {
          if (index >= start) continue;
          // Keep the first position of each item. Only update the snapshot copy.
          const id = 'text:' + event.itemId;
          const prefix = older.get(id);
          if (prefix?.type === 'text') {
            prefix.text = event.mode === 'replace' ? event.text : prefix.text + event.text;
          } else {
            older.set(id, { ...event, mode: 'replace' });
          }
          continue;
        }
        case 'approval_required':
        case 'approval_resolved':
          key = 'approval:' + event.approvalRef;
          break;
        case 'user_input_required':
          key = 'input:' + event.request.id;
          break;
        case 'user_input_resolved':
          key = 'input:' + event.requestId;
          break;
        default:
          continue;
      }
      older.delete(key);
      if (
        index < start &&
        (event.type === 'approval_required' || event.type === 'user_input_required')
      )
        older.set(key, event);
    }
  }
  return [...older.values(), ...events.slice(start)].map((event) => ({
    runId: run.runId,
    event: projectEvent(event),
  }));
}
