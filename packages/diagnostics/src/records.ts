import type {
  ConversationRunDetail,
  ConversationView,
  DiagnosticRange,
  MessageView,
  RunTrigger,
  TurnView,
} from '@hi-harness/contracts';
import type { StorageTransaction } from '@hi-harness/storage';

type Kind = 'decisions' | 'executions';
type Work = { view: TurnView; phase: string; trigger?: RunTrigger };
const ledgerBatchSize = 64;

/** Collect the selected records once, releasing the storage transaction before compression. */
export async function collectRecords(
  tx: StorageTransaction,
  range: DiagnosticRange,
  write: (chunk: string, kind: Kind) => Promise<void>,
) {
  const counts = { decisions: 0, executions: 0 };
  const pending = { decisions: '', executions: '' };
  async function emit(kind: Kind, collection: string, id: string, value: unknown) {
    pending[kind] += JSON.stringify({ collection, id, value }) + '\n';
    counts[kind]++;
    if (pending[kind].length >= 64 * 1024) {
      await write(pending[kind], kind);
      pending[kind] = '';
    }
  }
  for (const collection of ['events', 'event_batches', 'event_deliveries'] as const) {
    for await (const { id, value } of tx.diagnosticRows(collection, range))
      await emit('decisions', collection, id, value);
  }

  const conversationIds = new Set<string>();
  for (const { id, value } of await tx.conversationRows<MessageView>({
    kind: 'messages',
    ...range,
  })) {
    conversationIds.add(value.conversationId);
    await emit('executions', 'conversation-messages', id, value);
  }
  for (const {
    id,
    value: { view, phase, trigger },
  } of await tx.conversationRows<Work>({ kind: 'work', ...range })) {
    conversationIds.add(view.conversationId);
    await emit('executions', 'conversation-work', id, { view, phase, trigger });
  }
  for (const { id, value } of await tx.getMany<ConversationView>('conversation-views', [
    ...conversationIds,
  ]))
    await emit('executions', 'conversation-views', id, value);

  const batch: { id: string; value: ConversationRunDetail }[] = [];
  async function emitRunBatch() {
    const ledger = await tx.getMany(
      'conversation-executions',
      batch.map(({ id }) => id),
    );
    const ledgerById = new Map(ledger.map((record) => [record.id, record]));
    for (const {
      id,
      value: { run, session, events },
    } of batch) {
      await emit('executions', 'conversation-run-details', id, { run, session, events });
      const entry = ledgerById.get(id);
      if (entry) await emit('executions', 'conversation-executions', id, entry.value);
    }
    batch.length = 0;
  }
  for await (const row of tx.diagnosticRows<ConversationRunDetail>(
    'conversation-run-details',
    range,
  )) {
    batch.push(row);
    if (batch.length === ledgerBatchSize) await emitRunBatch();
  }
  if (batch.length) await emitRunBatch();
  for (const kind of ['decisions', 'executions'] as const)
    if (pending[kind]) await write(pending[kind], kind);
  return counts;
}
