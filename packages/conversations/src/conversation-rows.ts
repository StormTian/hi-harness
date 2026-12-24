import type {
  BackgroundRunPolicy,
  ConversationBinding,
  ConversationChange,
  ConversationView,
  MessageView,
  RequestContext,
  RunTrigger,
  RuntimeControlReceipt,
  TurnView,
} from '@hi-harness/contracts';
import type { StorageTransaction, StoredRecord, ConversationRowQuery } from '@hi-harness/storage';
import { deleteWorkRequest } from './work-requests.js';
import type { WorkRequestRef } from './work-requests.js';
import type { SidechatHandoffRecord, sidechatHandoffCollection } from './sidechat-handoffs.js';
import type { SidechatTitleInput } from './ports.js';

export interface Control {
  streamId: string;
  cursor: number;
  floor: number;
}
export type SteerDeliveryPhase = 'pending' | 'sending' | 'accepted' | 'not_delivered' | 'unknown';
export type Steering = {
  messageId: string;
  principalId: string;
  runId?: string;
  phase?: SteerDeliveryPhase;
  attemptId?: string;
};
export type Delivery = {
  fingerprint: string;
  origin: RequestContext;
  messageId: string;
  status: 'queued' | 'held' | 'steering';
  receipt?: RuntimeControlReceipt;
  steer?: {
    wake: 'now' | 'next';
    clientMessageId: string;
    trigger?: RunTrigger;
  };
};
export interface ActiveSteering {
  seq: number;
  conversationId: string;
  runId: string;
  inputId: string;
}
export const activeSteeringCollection = 'conversation-steering-active';
export interface Work {
  view: TurnView;
  origin: RequestContext;
  clientMessageId: string;
  enqueuedAt?: number;
  /** Permission confirmed by Main for this worker turn only. */
  dispatchPermission?: import('@hi-harness/contracts').RuntimePermission | null;
  phase: 'queued' | 'dispatching' | 'submitted' | 'blocked' | 'settled';
  /** Frozen request lives in `conversation-work-requests` until the turn settles. */
  requestRef?: WorkRequestRef;
  forceFullHistory?: true;
  recoveringAfterRestart?: true;
  attemptId?: string;
  cancelRequested: boolean;
  receipts: Record<string, string>;
  outputIds: string[];
  trigger?: RunTrigger;
  background?: BackgroundRunPolicy;
  /** Isolated background receipts must not replace the conversation's live binding. */
  executionBinding?: ConversationBinding;
  /** The dispatch may have taken effect. Never replay its trigger in a new request. */
  outcomeUnconfirmed?: true;
  /** Pre-merge native dispatch has no rehydratable process handle. Never re-submit it. */
  legacyUnresolved?: boolean;
}
export type Values = {
  'conversation-messages': MessageView;
  'sidechat-title-policy': 'suggest' | 'manual';
  'conversation-work': Work;
  'conversation-views': ConversationView;
  'conversation-bindings': ConversationBinding;
  'conversation-creations': string;
  'conversation-deliveries': Delivery;
  'conversation-external': { digest: string; messageId: string };
  'conversation-steering': Steering;
  [activeSteeringCollection]: ActiveSteering;
  'conversation-run-index': string;
  [sidechatHandoffCollection]: SidechatHandoffRecord;
};
export type KeyedCollection = Exclude<
  keyof Values,
  'conversation-messages' | 'conversation-work' | 'conversation-views'
>;
export type Kind<K extends ConversationRowQuery['kind']> = Omit<
  Extract<ConversationRowQuery, { kind: K }>,
  'kind'
>;
type Write = {
  collection: keyof Values;
  id: string;
  revision: number;
  before: string;
  value: Values[keyof Values];
  unsettled?: boolean;
};

/** Only rows read for mutation belong to this transaction. Range reads for history stay read-only. */
export class ConversationRows {
  /** Opening input frozen with the fallback title, submitted only after this transaction commits. */
  sidechatTitle?: SidechatTitleInput;
  private readonly edits = new Map<string, Write>();
  private changed = false;
  private originalCursor: number;

  constructor(
    readonly tx: StorageTransaction,
    readonly control: StoredRecord<Control>,
    private readonly writable: boolean,
  ) {
    this.originalCursor = control.value.cursor;
  }
  private track<C extends keyof Values>(collection: C, row: StoredRecord<Values[C]>): Values[C] {
    if (!this.writable) return row.value;
    const key = collection + '/' + row.id;
    const existing = this.edits.get(key);
    if (existing) return existing.value as Values[C];
    if (typeof row.value !== 'object') return row.value;
    this.edits.set(key, {
      collection,
      id: row.id,
      revision: row.revision,
      before: JSON.stringify(row.value),
      value: row.value,
      ...(collection === 'conversation-work'
        ? { unsettled: (row.value as Work).phase !== 'settled' }
        : {}),
    });
    return row.value;
  }
  async get<C extends keyof Values>(collection: C, id: string) {
    const edit = this.edits.get(collection + '/' + id);
    if (edit) return edit.value as Values[C];
    const row = await this.tx.get<Values[C]>(collection, id);
    return row ? this.track(collection, row) : undefined;
  }
  async put<C extends KeyedCollection>(collection: C, id: string, value: Values[C]) {
    const row = await this.tx.get<Values[C]>(collection, id);
    const updated = await this.tx.put(collection, {
      id,
      expectedRevision: row?.revision ?? null,
      value,
    });
    this.edits.delete(collection + '/' + id);
    this.changed = true;
    return this.track(collection, updated);
  }
  async insert<C extends keyof Values>(collection: C, id: string, value: Values[C]) {
    const row = await this.tx.put(collection, { id, expectedRevision: null, value });
    this.changed = true;
    return this.track(collection, row);
  }
  async views(query: Kind<'views'> = {}) {
    return (await this.tx.conversationRows<ConversationView>({ kind: 'views', ...query })).map(
      (r) => this.track('conversation-views', r),
    );
  }
  async createdConversationIds(ids: readonly string[]) {
    const rows = await this.tx.conversationRows<string>({
      kind: 'creations',
      conversationIds: ids,
    });
    return new Set(rows.map((row) => row.value));
  }
  async message(conversationId: string, messageId: string) {
    const [row] = await this.tx.conversationRows<MessageView>({
      kind: 'messages',
      conversationId,
      messageId,
      limit: 1,
    });
    return row ? this.track('conversation-messages', row) : undefined;
  }
  async messages(query: Kind<'messages'>) {
    return (await this.tx.conversationRows<MessageView>({ kind: 'messages', ...query })).map(
      (r) => r.value,
    );
  }
  async work(query: Kind<'work'>) {
    return (await this.tx.conversationRows<Work>({ kind: 'work', ...query })).map((r) =>
      this.track('conversation-work', r),
    );
  }
  async deliveries(query: Kind<'deliveries'>) {
    return (await this.tx.conversationRows<Delivery>({ kind: 'deliveries', ...query })).map(
      (r) => r.value,
    );
  }
  lastMessageSeq(id: string) {
    return this.tx.lastConversationMessageSeq(id);
  }
  deleteSteering(id: string) {
    this.edits.delete('conversation-steering/' + id);
    return this.tx.delete('conversation-steering', id);
  }
  async runIds(conversationId?: string, includeRunIds?: string[]) {
    return (
      await this.tx.conversationRows<string>({
        kind: 'runs',
        ...(conversationId && { conversationId }),
        ...(includeRunIds && { includeRunIds }),
      })
    ).map((row) => row.id);
  }
  async changes(after: number, limit: number) {
    return (
      await this.tx.conversationRows<ConversationChange>({ kind: 'changes', after, limit })
    ).map((row) => row.value);
  }
  async change(payload: Omit<ConversationChange, 'cursor'>, retention: number) {
    const control = this.control.value;
    const offset = ++control.cursor;
    const id = (index: number) => String(index).padStart(16, '0');
    await this.tx.put('conversation-changes', {
      id: id(offset),
      expectedRevision: null,
      value: { ...payload, cursor: control.streamId + ':' + offset },
    });
    while (control.floor < offset - retention)
      await this.tx.delete('conversation-changes', id(++control.floor));
  }
  async flush() {
    for (const entry of this.edits.values()) {
      if (JSON.stringify(entry.value) === entry.before) continue;
      await this.tx.put(entry.collection, {
        id: entry.id,
        expectedRevision: entry.revision,
        value: entry.value,
      });
      if (
        entry.unsettled &&
        (entry.value as Work).phase === 'settled' &&
        (entry.value as Work).requestRef
      )
        await deleteWorkRequest(this.tx, entry.id);
      this.changed = true;
    }
    if (this.changed || this.control.value.cursor !== this.originalCursor)
      return (
        await this.tx.put('conversation-control', {
          id: 'main',
          expectedRevision: this.control.revision,
          value: this.control.value,
        })
      ).revision;
    return this.control.revision;
  }
}
