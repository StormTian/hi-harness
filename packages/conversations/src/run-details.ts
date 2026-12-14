import {
  ApplicationError,
  type ConversationRunDetail,
  type JsonValue,
} from '@hi-harness/contracts';
import type { StorageTransaction, StoredRecord } from '@hi-harness/storage';

/**
 * One record per Run, so a long Run no longer rewrites the whole conversation state.
 * It is the only copy of the Run body; the native ledger (`conversation-runs`) keeps
 * idempotency and binding fields and folds live events into this record.
 */
const collection = 'conversation-run-details';

export function getRunDetail(tx: StorageTransaction, runId: string) {
  return tx.get<ConversationRunDetail>(collection, runId);
}

export async function putRunDetail(tx: StorageTransaction, detail: ConversationRunDetail) {
  const current = await getRunDetail(tx, detail.run.runId);
  // Events only grow. A result read before later live events must not roll the body back;
  // the next reconciliation carries the newer body.
  if (current && current.value.events.length > detail.events.length) return;
  await tx.put(collection, {
    id: detail.run.runId,
    expectedRevision: current?.revision ?? null,
    value: detail as unknown as JsonValue,
  });
}

function requireAll<T>(rows: StoredRecord<T>[], count: number) {
  if (rows.length !== count)
    throw new ApplicationError('unavailable', 'Conversation run detail is missing');
  return rows;
}

export async function getRunBodies(tx: StorageTransaction, runIds: readonly string[]) {
  return requireAll(await tx.getConversationRuns(runIds), runIds.length);
}

export async function getRunDetails(tx: StorageTransaction, runIds: readonly string[]) {
  const rows = requireAll(
    await tx.getMany<ConversationRunDetail>(collection, runIds),
    runIds.length,
  );
  return rows;
}
