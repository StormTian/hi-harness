import { t } from '../../i18n/locale.js';
import type { ChatSnapshot } from '@hi-harness/contracts';

function jsonObject(text?: string) {
  if (!text) return;
  try {
    return JSON.parse(text);
  } catch {
    // Older records and bounded traces may omit or truncate the payload.
    return undefined;
  }
}

export function skillName(tool: string, input?: string): string | undefined {
  if (tool !== 'skill') return;
  const name: unknown = jsonObject(input)?.name;
  return typeof name === 'string' && /^[a-zA-Z0-9._-]{1,128}$/.test(name) ? name : undefined;
}

export function toolFailure(code?: string, output?: string) {
  const busy = (code ?? jsonObject(output)?.details?.error) === 'E_EXTENSION_BUSY';
  return busy ? t('desktop.toolDiagnostics.busy') : t('desktop.toolDiagnostics.failed');
}

export function runToolNotice(
  chat: Pick<ChatSnapshot, 'events' | 'runId' | 'status'>,
): string | undefined {
  if (!chat.runId || (chat.status !== 'failed' && chat.status !== 'unknown_outcome')) return;
  const events = chat.events.filter((row) => row.runId === chat.runId).map((row) => row.event);
  const completed = events.filter((event) => event.type === 'tool_completed');
  const failure = completed.filter((event) => event.failed).at(-1);
  if (failure?.type !== 'tool_completed') return;
  const call = events.find(
    (event) => event.type === 'tool_started' && event.callId === failure.callId,
  );
  const skill = skillName(failure.name, call?.type === 'tool_started' ? call.input : undefined);
  const completedIds = new Set(completed.map((event) => event.callId));
  const unresolved = events.filter(
    (event) => event.type === 'tool_started' && !completedIds.has(event.callId),
  ).length;
  const suffix = unresolved ? t('desktop.toolDiagnostics.unresolved', { count: unresolved }) : '';
  return t('desktop.toolDiagnostics.summary', {
    label: skill ? t('desktop.toolDiagnostics.readSkill', { name: skill }) : failure.name,
    error: toolFailure(failure.errorCode, failure.output),
    suffix,
  });
}
