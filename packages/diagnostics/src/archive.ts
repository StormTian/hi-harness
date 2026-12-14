import { createHash } from 'node:crypto';
import { Readable } from 'node:stream';
import {
  ApplicationError,
  type DiagnosticRange,
  type DiagnosticWarningCode,
} from '@hi-harness/contracts';
import { createPrivateFile, streamLogWindow } from '@hi-harness/fs';
import { ZipFile } from 'yazl';

const maxArchiveBytes = 200 * 1024 * 1024;

/** Native asynchronous compression, backpressure, and ZIP64 for large original files. */
export async function createArchive(path: string) {
  const output = await createPrivateFile(path);
  const zip = new ZipFile();
  const stream = zip.outputStream as Readable;
  const sources = new Set<Readable>();
  const digest = createHash('md5');
  let bytes = 0;
  let failure: Error | undefined;
  zip.on('error', (error: Error) => stream.destroy(error));
  const drained = (async () => {
    for await (const chunk of stream) {
      if (bytes + chunk.length > maxArchiveBytes)
        throw new ApplicationError('too_large', 'Diagnostic archive exceeds 200 MiB');
      await output.writeFile(chunk);
      digest.update(chunk);
      bytes += chunk.length;
    }
  })().catch((error: Error) => {
    failure = error;
    for (const source of sources) source.destroy();
  });
  return {
    add(name: string, input: AsyncIterable<Uint8Array>) {
      if (failure) throw failure;
      zip.addReadStreamLazy(name, { mode: 0o100600 }, (ready) => {
        const source = Readable.from(input);
        sources.add(source);
        source.on('error', (error) => stream.destroy(error));
        source.once('close', () => sources.delete(source));
        ready(null, source);
      });
    },
    async finish() {
      zip.end();
      await drained;
      if (failure) throw failure;
      return { bytes, contentMd5: digest.digest('base64') };
    },
    async close() {
      stream.destroy();
      for (const source of sources) source.destroy();
      await drained;
      await output.close();
    },
  };
}

export async function* runtimeLog(
  path: string | undefined,
  range: DiagnosticRange,
  warningCodes: DiagnosticWarningCode[],
) {
  const report = (status: { undatedLines: number } | null) => {
    if (!status) warningCodes.push('runtime_logs_unavailable');
    else if (status.undatedLines) warningCodes.push('runtime_logs_missing_timestamps');
  };
  if (path) yield* streamLogWindow(path, Date.parse(range.from), Date.parse(range.to), report);
  else report(null);
}
