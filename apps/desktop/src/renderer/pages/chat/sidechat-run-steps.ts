import type { ChatSnapshot, RecordedMessage } from '@hi-harness/contracts';
import { t } from '../../i18n/locale.js';
import { stripSidechatSystemText } from './chat-timeline.js';

export function stepKind(name: string) {
  const key = name.toLowerCase().replace(/[_-]/g, '');
  if (/^(commandexecution|execcommand|exec|bash|shell|shellcommand|runcommand)$/.test(key))
    return 'command';
  if (/^(read|readfile|readtextfile|cat)$/.test(key)) return 'read';
  if (/^(edit|write|editfile|writefile|multiedit|filechange|applypatch)$/.test(key)) return 'edit';
  if (/^(search|grep|glob|find|rg|listfiles|searchfiles|filesearch)$/.test(key)) return 'search';
  const tool = name
    .toLowerCase()
    .split(/__|[.:/]/)
    .at(-1)!
    .replace(/[_-]/g, '');
  if (
    /^(websearch|webfetch|searchweb|fetchurl|websearchpreview|websearchrequest|fetchwebpage|openurl)$/.test(
      tool,
    )
  )
    return 'web';
  return 'other';
}

type StepKind = ReturnType<typeof stepKind>;
type RunStep = {
  id: number;
  name: string;
  kind: StepKind;
  input: string;
  output: string;
  pending: boolean;
  warning: string | undefined;
};

type Paragraph = { kind: 'text'; id: number; text: string };

export function buildRunSteps(
  events: ChatSnapshot['events'] | undefined,
  runId: string,
  replies: readonly string[] = [],
) {
  const rows: (RunStep | Paragraph)[] = [];
  const steps: RunStep[] = [];
  const pending = new Map<string, RunStep>();
  const paragraphs = new Map<string, Paragraph>();
  let lastTool = -1;
  for (const row of events ?? []) {
    if (row.runId !== runId) continue;
    const event = row.event;
    if (event.type === 'text') {
      const paragraph = paragraphs.get(event.itemId) ?? {
        kind: 'text',
        id: event.sequence,
        text: '',
      };
      if (!paragraphs.has(event.itemId)) {
        paragraphs.set(event.itemId, paragraph);
        rows.push(paragraph);
      }
      paragraph.text = event.mode === 'append' ? paragraph.text + event.text : event.text;
      paragraph.id = event.sequence;
      continue;
    }
    if (event.type !== 'tool_started' && event.type !== 'tool_completed') continue;
    const { callId, name, sequence } = event;
    const start = event.type === 'tool_completed' && pending.get(callId);
    const step: RunStep = start || {
      id: sequence,
      name,
      kind: stepKind(name),
      input: '',
      output: '',
      pending: false,
      warning: undefined,
    };
    if (!start) {
      lastTool = sequence;
      steps.push(step);
      rows.push(step);
    }
    step.pending = event.type === 'tool_started';
    if (event.type === 'tool_started') {
      step.input = event.input ?? '';
      pending.set(callId, step);
    } else {
      step.output = event.output ?? '';
      if (event.failed) step.warning = step.output.trim().split(/[\r\n]/, 1)[0] ?? '';
      pending.delete(callId);
    }
  }
  // A trailing text item may become the final reply. Only show confirmed interim text.
  const visible = rows.filter((row) => {
    if (row.kind !== 'text') return true;
    row.text = stripSidechatSystemText(row.text).trim();
    return (
      row.id > 0 &&
      row.id < lastTool &&
      row.text &&
      !replies.some((reply) => reply.includes(row.text))
    );
  });
  return { rows: visible, steps, thinking: pending.size === 0 };
}

// Older turns have no snapshot events. Use the recorded calls and their paired results.
export function recordedRunSteps(messages: RecordedMessage[]) {
  const rows: (RunStep | Paragraph)[] = [];
  const steps: RunStep[] = [];
  const calls = new Map<string, RunStep>();
  for (const message of messages) {
    for (const part of message.content) {
      if (part.type === 'tool_call') {
        const step: RunStep = {
          id: rows.length,
          name: part.name,
          kind: stepKind(part.name),
          input: part.arguments ?? '',
          output: '',
          warning: undefined,
          pending: false,
        };
        calls.set(part.callId, step);
        steps.push(step);
        rows.push(step);
      } else if (part.type === 'tool_result') {
        const step = calls.get(part.callId);
        if (!step) continue;
        step.output = part.content ?? '';
        if (part.isError) step.warning = step.output.trim().split(/[\r\n]/, 1)[0] ?? '';
      } else if (message.role === 'assistant' && message.phase !== 'final_answer') {
        const text = stripSidechatSystemText(part.text).trim();
        if (text) rows.push({ kind: 'text', id: rows.length, text });
      }
    }
  }
  return { rows, steps, thinking: false };
}

export function runDuration(seconds: number) {
  const whole = Math.floor(seconds);
  return (whole >= 60 ? Math.floor(whole / 60) + 'm ' : '') + (whole % 60) + 's';
}

function compact(text: string) {
  const line = text.trim().replace(/\s+/g, ' ');
  return line.length > 80 ? line.slice(0, 79) + '…' : line;
}

export function displayCommand(input: string) {
  let command = input.trim();
  if (command.startsWith('{')) {
    try {
      const data = JSON.parse(command);
      if (typeof data.description === 'string' && data.description.trim())
        return compact(data.description);
      const value = data.command ?? data.cmd;
      if (typeof value === 'string') command = value.trim();
    } catch {
      // A snapshot may contain truncated JSON.
    }
  }
  const wrapper = /^(?:\/\S*\/)?(?:ba|z|da)?sh\s+-(?:l?c|cl)\s+(['"])/.exec(command);
  if (wrapper) {
    // A bounded snapshot can end before the wrapper's closing quote.
    command = command.slice(wrapper[0].length);
    if (command.endsWith(wrapper[1]!)) command = command.slice(0, -1);
    if (wrapper[1] === '"') command = command.replace(/\\(["\\])/g, '$1');
  }
  let quote = '';
  let start = 0;
  for (let i = 0; i <= command.length; i++) {
    const char = command[i];
    if (char !== undefined) {
      if (char === '\\' && quote !== "'") {
        if (i + 1 < command.length) i++;
        continue;
      }
      if (quote) {
        if (char === quote) quote = '';
        continue;
      }
      if (char === '"' || char === "'") {
        quote = char;
        continue;
      }
      if (char === '&') {
        if (/[<>]/.test(command[i - 1] ?? '') || command[i + 1] === '>') continue;
      } else if (char !== ';' && char !== '\n') continue;
    }
    const statement = command.slice(start, i).trim();
    if (statement && !/^(cd|export)\s/.test(statement)) return compact(statement);
    start = i + 1;
  }
  return compact(command);
}

export function summarizeSteps(steps: readonly Pick<RunStep, 'kind'>[]) {
  const counts = new Map<Exclude<StepKind, 'other'>, number>();
  for (const { kind } of steps) {
    if (kind !== 'other') counts.set(kind, (counts.get(kind) ?? 0) + 1);
  }
  let remaining = steps.length;
  const parts = [...counts].map(([kind, count]) => {
    remaining -= count;
    return t(`desktop.sidechats.summary.${kind}${count === 1 ? 'One' : ''}`, { count });
  });
  if (remaining > 0) parts.push(t('desktop.sidechats.summary.other', { count: remaining }));
  return parts.join(t('desktop.sidechats.summary.separator'));
}
