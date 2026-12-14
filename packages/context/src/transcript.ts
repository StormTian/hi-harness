import { observePreparation, observePreparationSync } from '@hi-harness/observability';
import path from 'node:path';
import { localFileRevision, publishPrivateTextSnapshot } from '@hi-harness/fs';
import type { AgentDefinition, ConversationRun, MessageContent } from '@hi-harness/contracts';

/** Character budget of the history restored into a new native session. */
export const restoredHistoryMaxChars = 64_000;
/** The most recent Agent loops restored in full. */
export const restoredRunsInFull = 5;
/** Earlier non-human messages are cut to this length. */
const earlierMessageMaxChars = 300;

// Store only version metadata; the database remains the source of the Run bodies.
const archived = new Map<
  string,
  { fileRevision: string; runs: { id: string; revision: number }[] }
>();

// Keep JSON encoding and file writes interleaved even when a cold restore spans thousands of Runs.
function* transcriptChunks(
  runs: readonly ConversationRun[],
  from: number,
  counts: { runs: number; serializeMs: number; bytes: number },
) {
  counts.runs = runs.length - from;
  let serializeMs = 0;
  do {
    const start = performance.now();
    let text = '';
    while (from < runs.length && text.length < 256 * 1024) {
      text += JSON.stringify(runs[from++]) + '\n';
    }
    const bytes = Buffer.from(text || '\n');
    serializeMs += performance.now() - start;
    counts.serializeMs = Math.round(serializeMs);
    counts.bytes += bytes.length;
    yield bytes;
  } while (from < runs.length);
}

/** Publish recovered Runs separately when only a recent window was loaded. */
export async function writeTranscript(
  agent: Pick<AgentDefinition, 'workspace'>,
  conversationId: string,
  runs: readonly ConversationRun[],
  revisions?: readonly number[],
  truncated = false,
): Promise<string> {
  const file = path.join(
    agent.workspace,
    'conversations',
    `${conversationId}${truncated ? '.recent' : ''}.jsonl`,
  );
  const full = { runs: 0, serializeMs: 0, bytes: 0 };
  const append = { runs: 0, serializeMs: 0, bytes: 0 };
  const measureWrite = <T>(stage: string, work: () => Promise<T>) =>
    observePreparation(
      'transcript.' + stage,
      work,
      stage === 'full.write' ? full : stage === 'append.write' ? append : undefined,
    );
  if (!revisions || revisions.length !== runs.length || !runs.length) {
    await publishPrivateTextSnapshot(
      file,
      () => transcriptChunks(runs, 0, full),
      undefined,
      measureWrite,
    );
    return file;
  }
  const previous = archived.get(file);
  const prefix =
    previous &&
    previous.runs.length <= runs.length &&
    previous.runs.every((row, i) => row.id === runs[i]!.runId && row.revision === revisions[i])
      ? previous
      : undefined;
  if (
    prefix?.runs.length === runs.length &&
    (await measureWrite('check_revision', () => localFileRevision(file))) === prefix.fileRevision
  )
    return observePreparationSync('transcript.reuse', () => file, { runs: runs.length, bytes: 0 });
  const fileRevision = await publishPrivateTextSnapshot(
    file,
    () => transcriptChunks(runs, 0, full),
    prefix && prefix.runs.length < runs.length
      ? {
          revision: prefix.fileRevision,
          suffix: () => transcriptChunks(runs, prefix.runs.length, append),
        }
      : undefined,
    measureWrite,
  );
  archived.delete(file);
  archived.set(file, {
    fileRevision,
    runs: runs.map((run, i) => ({ id: run.runId, revision: revisions[i]! })),
  });
  if (archived.size > 128) archived.delete(archived.keys().next().value!);
  return file;
}

const contentText = (part: MessageContent) =>
  part.type === 'text'
    ? part.text
    : part.type === 'tool_call'
      ? `[Call ${part.name}${part.arguments ? ' ' + part.arguments : ''}]`
      : part.name === 'skill' && !part.isError
        ? '[Skill read. Historical text omitted. Read the current version from the skill directory.]'
        : `[${part.name} ${part.isError ? 'failed' : 'returned'}${part.content ? ': ' + part.content : ''}]`;

const triggerLabel = (run: ConversationRun) =>
  run.trigger.kind === 'human'
    ? 'User initiated'
    : run.trigger.kind === 'event'
      ? `Event: ${run.trigger.summary}`
      : `Other session: ${run.trigger.summary}`;

interface Line {
  run: number;
  order: number;
  human: boolean;
  text: string;
}

/**
 * Render recorded Agent loops into a bounded history, oldest first.
 * The latest five loops are kept whole; earlier loops keep human messages and cut the rest.
 * If even the latest loops overflow, newer messages and human messages win.
 */
export function restoredHistory(
  runs: readonly ConversationRun[],
  budget = restoredHistoryMaxChars,
): string {
  const ordered = [...runs].sort((a, b) => a.startedAt.localeCompare(b.startedAt));
  const recentFrom = Math.max(0, ordered.length - restoredRunsInFull);
  const lines: Line[] = [];
  ordered.forEach((run, index) => {
    const recent = index >= recentFrom;
    lines.push({
      run: index,
      order: lines.length,
      human: true,
      text: `## ${run.startedAt} · ${triggerLabel(run)} · ${run.status}`,
    });
    for (const message of run.messages) {
      const human = message.origin.kind === 'human';
      let text = `${message.role}: ${message.content.map(contentText).join(' ')}`;
      if (!recent && !human && text.length > earlierMessageMaxChars)
        text = text.slice(0, earlierMessageMaxChars) + '…';
      lines.push({ run: index, order: lines.length, human, text });
    }
  });
  const size = (line: Line) => line.text.length + 1;
  const kept = new Set<Line>();
  let used = 0;
  const take = (candidates: Line[]) => {
    for (const line of candidates) {
      if (used + size(line) > budget) continue;
      kept.add(line);
      used += size(line);
    }
  };
  const newestFirst = (a: Line, b: Line) => b.order - a.order;
  const recent = lines.filter((line) => line.run >= recentFrom);
  const earlier = lines.filter((line) => line.run < recentFrom);
  // Recent loops: human messages first, then everything else, both newest first.
  take(recent.filter((line) => line.human).sort(newestFirst));
  take(recent.filter((line) => !line.human).sort(newestFirst));
  // Earlier loops fill what is left, again preferring humans and newer lines.
  take(earlier.filter((line) => line.human).sort(newestFirst));
  take(earlier.filter((line) => !line.human).sort(newestFirst));
  const omitted = lines.length - kept.size;
  return [
    ...(omitted ? [`(${omitted} older or longer records omitted. See the transcript file.)`] : []),
    ...lines.filter((line) => kept.has(line)).map((line) => line.text),
  ].join('\n');
}
