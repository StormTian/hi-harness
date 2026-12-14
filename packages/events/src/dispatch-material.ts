import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { Readable } from 'node:stream';
import { ApplicationError, type EventMaterialReader } from '@hi-harness/contracts';
import { createPrivateFile, readLocalFileChunks, withPrivateTempDirectory } from '@hi-harness/fs';

const pageChars = 8192;

/** The file lives on the Runtime host, including when the Harness runs on another machine. */
export function withDispatchMaterial(
  events: Iterable<object>,
  signal: AbortSignal,
  run: (path: string, read: EventMaterialReader) => Promise<void>,
) {
  return withPrivateTempDirectory(async (directory) => {
    const path = join(directory, 'events.jsonl');
    const file = await createPrivateFile(path);
    try {
      for (const event of events) {
        signal.throwIfAborted();
        await file.writeFile(JSON.stringify(event) + '\n');
      }
    } finally {
      await file.close();
    }

    await run(path, async ({ path: requested, line = 1, offset = 0, search }) => {
      signal.throwIfAborted();
      if (requested !== path) throw new ApplicationError('forbidden', 'Outside this event window');
      const stream = Readable.from(readLocalFileChunks(path));
      const lines = createInterface({ input: stream, crlfDelay: Infinity });
      let number = 0;
      let content = '';
      try {
        for await (const text of lines) {
          signal.throwIfAborted();
          if (++number < line || (search && !text.includes(search))) continue;
          const start = number === line ? offset : 0;
          let end = Math.min(text.length, start + pageChars - content.length);
          // Keep surrogate pairs intact when a single JSON record spans several reads.
          if (end < text.length && /[\uD800-\uDBFF]/u.test(text.charAt(end - 1))) end--;
          content += text.slice(start, end);
          if (end < text.length) return { content, next: { line: number, offset: end } };
          content += '\n';
          if (content.length >= pageChars)
            return { content, next: { line: number + 1, offset: 0 } };
        }
        return { content, next: null };
      } finally {
        lines.close();
        stream.destroy();
      }
    });
  });
}
