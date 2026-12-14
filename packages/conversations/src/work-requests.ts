import { createHash } from 'node:crypto';
import { ApplicationError, type ConversationBinding, type JsonValue } from '@hi-harness/contracts';
import type { StorageTransaction } from '@hi-harness/storage';
import type { ConversationRunRequest } from './ports.js';

/** Frozen requests of unsettled turns, one record per turnId, deleted when the turn settles. */
const collection = 'conversation-work-requests';

/** What a turn keeps of its frozen request: enough for receipt and stale-binding checks. */
export interface WorkRequestRef {
  fingerprint: string;
  binding?: ConversationBinding;
}

function requestRef(request: ConversationRunRequest): WorkRequestRef {
  return {
    fingerprint: createHash('sha256').update(JSON.stringify(request)).digest('hex'),
    ...(request.binding ? { binding: structuredClone(request.binding) } : {}),
  };
}

export async function putWorkRequest(
  tx: StorageTransaction,
  turnId: string,
  request: ConversationRunRequest,
) {
  const current = await tx.get(collection, turnId);
  await tx.put(collection, {
    id: turnId,
    expectedRevision: current?.revision ?? null,
    value: request as unknown as JsonValue,
  });
  return requestRef(request);
}

export async function getWorkRequest(
  tx: StorageTransaction,
  turnId: string,
  ref: WorkRequestRef,
): Promise<ConversationRunRequest> {
  const row = await tx.get<ConversationRunRequest>(collection, turnId);
  // The ref and the record commit together; a gap or mismatch means storage was edited.
  if (!row || requestRef(row.value).fingerprint !== ref.fingerprint)
    throw new ApplicationError('unavailable', 'Conversation work request is missing');
  return row.value;
}

export const deleteWorkRequest = (tx: StorageTransaction, turnId: string) =>
  tx.delete(collection, turnId);
