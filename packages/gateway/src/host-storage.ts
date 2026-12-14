import { createHash, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  ApplicationError,
  storageInstancesCommandSchema,
  type StorageInstancesCommand,
  type StorageInstancesController,
} from '@hi-harness/contracts';

export const hostStoragePath = '/_hh/runtime/storage-instances';
const MAX_BODY_BYTES = 64 * 1024;
const LOOPBACK_ADDRESSES: ReadonlySet<string> = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);

const digest = (value: string) => createHash('sha256').update(value).digest();

export interface HostStorageControl {
  readonly token: string;
  readonly controller: StorageInstancesController;
}

function send(response: ServerResponse, status: number, value: unknown): void {
  response.writeHead(status, { 'Content-Type': 'application/json' });
  response.end(JSON.stringify(value));
}

async function readCommand(request: IncomingMessage): Promise<StorageInstancesCommand> {
  const mediaType = request.headers['content-type']?.split(';', 1)[0]?.trim().toLowerCase();
  if (mediaType !== 'application/json') {
    throw new ApplicationError('invalid_request', 'Invalid storage command content type');
  }

  const declaredLength = Number(request.headers['content-length']);
  if (Number.isFinite(declaredLength) && declaredLength > MAX_BODY_BYTES) {
    throw new ApplicationError('too_large', 'Storage command too large');
  }

  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    const bytes = Buffer.from(chunk as Uint8Array);
    size += bytes.length;
    if (size > MAX_BODY_BYTES) {
      throw new ApplicationError('too_large', 'Storage command too large');
    }
    chunks.push(bytes);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new ApplicationError('invalid_request', 'Invalid storage command JSON');
  }

  const validated = storageInstancesCommandSchema.safeParse(parsed);
  if (!validated.success) {
    throw new ApplicationError('invalid_request', 'Invalid storage command');
  }
  return validated.data;
}

const FAILURE_STATUS: Partial<Record<ApplicationError['code'], number>> = {
  invalid_request: 400,
  forbidden: 403,
  not_found: 404,
  conflict: 409,
  too_large: 413,
  unavailable: 503,
};

export function createHostStorageHandler({ token, controller }: HostStorageControl) {
  if (!/^[a-f0-9]{64}$/.test(token)) {
    throw new Error('Invalid host storage capability token');
  }
  const expected = digest(`Bearer ${token}`);

  return async function handleHostStorage(
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<void> {
    if (
      request.headers.origin !== undefined ||
      !LOOPBACK_ADDRESSES.has(request.socket.remoteAddress ?? '') ||
      !timingSafeEqual(expected, digest(request.headers.authorization ?? ''))
    ) {
      send(response, 404, { error: 'not_found' });
      return;
    }

    if (request.method !== 'POST' || request.url !== hostStoragePath) {
      send(response, 404, { error: 'not_found' });
      return;
    }

    try {
      const command = await readCommand(request);
      const result = await controller.execute(command);
      send(response, 200, result);
    } catch (error) {
      const code = error instanceof ApplicationError ? error.code : 'unavailable';
      const status = FAILURE_STATUS[code] ?? 503;
      if (status === 413) {
        response.setHeader('Connection', 'close');
      }
      send(response, status, { error: FAILURE_STATUS[code] ? code : 'unavailable' });
    }
  };
}
