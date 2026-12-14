import { ApplicationError } from '@hi-harness/contracts';

/** Limit the decoded HTTP body even when a provider streams it without Content-Length. */
export async function readMediaResponse(response: Response, limit: number): Promise<Buffer> {
  const reader = response.body?.getReader();
  if (!reader) throw new ApplicationError('unavailable', 'Empty media service response');
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) return Buffer.concat(chunks, size);
      size += value.byteLength;
      if (size > limit) {
        await reader.cancel();
        throw new ApplicationError('unavailable', 'Media service response exceeds the size limit');
      }
      chunks.push(value);
    }
  } catch (error) {
    if (error instanceof ApplicationError) throw error;
    throw new ApplicationError('unavailable', 'Media service response interrupted');
  } finally {
    reader.releaseLock();
  }
}
