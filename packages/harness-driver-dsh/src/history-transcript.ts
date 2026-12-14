import { constants } from 'node:fs';
import { open, readdir, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { createZstdDecompress } from 'node:zlib';
import {
  WorkspaceError,
  formatReferenceTurn,
  referenceTurnSeparator,
} from '@hi-harness/harness-adapter/driver';

const maxTranscriptBytes = 16 * 1024 * 1024;
const maxRecordBytes = 64 * 1024 * 1024;
const earlySkipBytes = 64 * 1024;
const headPreviewBytes = 4096;
const separatorBytes = Buffer.byteLength(referenceTurnSeparator);
type Message = { id: string; role: 'user' | 'assistant'; text: string };

const zstdMagic = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);

// Node 22 stops at the first Zstandard frame if a single write spans a frame boundary.
// DSH appends standard frames. An extra split inside compressed data is harmless.
async function* splitZstdWrites(source: AsyncIterable<Buffer>) {
  for await (const chunk of source) {
    let start = 0;
    for (let i = chunk.indexOf(0x28, 1); i !== -1; i = chunk.indexOf(0x28, i + 1)) {
      // Also split before a header whose remaining bytes arrive in the next read.
      const prefix = chunk.subarray(i, i + zstdMagic.length);
      if (prefix.equals(zstdMagic.subarray(0, prefix.length))) {
        yield chunk.subarray(start, i);
        start = i;
      }
    }
    yield chunk.subarray(start);
  }
}

// DSH's JSONL store escapes UTF-16 code units and truncates only the project component.
function segment(value: string) {
  if (value === '.' || value === '..') return '~002E'.repeat(value.length);
  return value.replace(
    /[^A-Za-z0-9._-]/g,
    (ch) => '~' + ch.charCodeAt(0).toString(16).toUpperCase().padStart(4, '0'),
  );
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function visibleMessage(event: Record<string, unknown>, version: number): Message | undefined {
  if (event.surfaceOp !== 'append' || !record(event.data)) return;
  const data = event.data;
  let message: Record<string, unknown>;
  let role: Message['role'];
  if (event.type === 'user/message' && record(data.source) && data.source.kind === 'user') {
    if (data.role !== 'user' && !(version === 0 && data.role === undefined)) return;
    role = 'user';
    message = data;
  } else if (event.type === 'assistant/message') {
    role = 'assistant';
    if (record(data.message) && data.message.role === 'assistant') message = data.message;
    else if (version === 0 && !data.message && record(data.provenance)) message = data;
    else return;
  } else return;
  if (!Array.isArray(message.content)) return;
  const text = message.content
    .filter(record)
    .filter((part) => part.type === 'text' && typeof part.text === 'string')
    .map((part) => part.text)
    .join('\n');
  if (text.trim())
    return { id: typeof message.id === 'string' ? message.id : String(event.seq), role, text };
}

async function findArchive(home: string, id: string, cwd: string) {
  const root = await realpath(home);
  const slug = segment(cwd.replace(/[/\\:]+/g, '-')).replace(/^-+/, '') || 'root';
  const dir = join(root, 'sessions', '--' + slug.slice(0, 251) + '--', segment(id));
  if ((await realpath(dir)) !== dir) throw new WorkspaceError('unavailable');
  const generations = (await readdir(dir))
    .flatMap((name) => {
      const match = /^session(?:\.v([1-9]\d*))?\.jsonl(?:\.zstd)?$/.exec(name);
      return match ? [{ name, version: Number(match[1] ?? 0) }] : [];
    })
    .sort((a, b) => b.version - a.version);
  const latest = generations[0];
  if (!latest) throw new WorkspaceError('unavailable');
  if (latest.version > 4 || latest.version === generations[1]?.version)
    throw new WorkspaceError('unsupported', 'Unsupported or ambiguous DSH session log');
  const path = join(dir, latest.name);
  if ((await realpath(path)) !== path) throw new WorkspaceError('unavailable');
  return { path, version: latest.version };
}

async function readArchive(home: string, id: string, cwd: string): Promise<Message[]> {
  const { path, version } = await findArchive(home, id, cwd);
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || !stat.size) throw new WorkspaceError('unavailable');
    const messages: Message[] = [];
    let header = false;
    let size = 0;
    function consume(bytes: Buffer) {
      const row: unknown = JSON.parse(bytes.toString('utf8'));
      if (!record(row)) throw new Error('Invalid DSH session record');
      if (!header) {
        if (row.type !== 'session' || row.version !== version || row.id !== id || row.cwd !== cwd)
          throw new WorkspaceError('unavailable', 'DSH session identity mismatch');
        header = true;
        return;
      }
      const msg = visibleMessage(row, version);
      if (!msg) return;
      size += Buffer.byteLength(formatReferenceTurn(msg)) + (messages.length ? separatorBytes : 0);
      if (size > maxTranscriptBytes)
        throw new WorkspaceError('rejected', 'Session reference exceeds 16 MiB');
      messages.push(msg);
    }
    const isLikelyDialogueHead = (head: string): boolean => {
      const typeMatch = /"type"\s*:\s*"([^"]+)"/.exec(head);
      if (typeMatch && typeMatch[1] !== 'user/message' && typeMatch[1] !== 'assistant/message') {
        return false;
      }
      const opMatch = /"surfaceOp"\s*:\s*"([^"]+)"/.exec(head);
      if (opMatch && opMatch[1] !== 'append') {
        return false;
      }
      return true;
    };
    const isConfirmedDialogueHead = (head: string): boolean =>
      /"type"\s*:\s*"(?:user|assistant)\/message"/.test(head);
    // Freeze the byte range at open. Parse one record at a time, including across zstd frames.
    const source = file.createReadStream({ end: stat.size - 1 });
    const collect = async (chunks: AsyncIterable<Buffer>) => {
      let fragments: Buffer[] = [];
      let length = 0;
      let head = '';
      let skipLine = false;
      for await (const chunk of chunks) {
        let start = 0;
        while (start < chunk.length) {
          const end = chunk.indexOf(10, start);
          const slice = chunk.subarray(start, end < 0 ? chunk.length : end);
          length += slice.length;
          if (!skipLine) {
            if (head.length < headPreviewBytes) {
              head += slice.subarray(0, headPreviewBytes - head.length).toString('utf8');
            }
            if (header && length > earlySkipBytes && !isLikelyDialogueHead(head)) {
              skipLine = true;
              fragments = [];
            } else if (length > maxRecordBytes) {
              if (!header || isConfirmedDialogueHead(head)) {
                throw new WorkspaceError('rejected', 'DSH session record exceeds 64 MiB');
              }
              skipLine = true;
              fragments = [];
            } else {
              fragments.push(slice);
            }
          }
          if (end < 0) break;
          if (!skipLine) {
            consume(fragments.length === 1 ? slice : Buffer.concat(fragments, length));
          }
          fragments = [];
          length = 0;
          head = '';
          skipLine = false;
          start = end + 1;
        }
      }
      if (length || !header) throw new Error('Incomplete DSH session log');
    };
    if (path.endsWith('.zstd')) {
      const decoder = createZstdDecompress();
      await pipeline(source, splitZstdWrites, decoder, collect);
      if (decoder.bytesWritten !== stat.size) throw new Error('Incomplete DSH session log');
    } else await pipeline(source, collect);
    return messages;
  } finally {
    await file.close();
  }
}

export async function readDshTranscript(home: string, id: string, cwd: string) {
  try {
    return await readArchive(home, id, cwd);
  } catch (error) {
    if (error instanceof WorkspaceError) throw error;
    // Do not include private paths or JSON fragments in a public error.
    const missing = record(error) && (error.code === 'ENOENT' || error.code === 'ENOTDIR');
    throw new WorkspaceError(
      missing ? 'unavailable' : 'unknown',
      'Cannot read the selected DSH session log',
    );
  }
}
