import type {
  DecisionSnapshot,
  EventRecord,
  ReceivedEvent,
  RequestContext,
} from '@hi-harness/contracts';
import type { StorageService, StorageTransaction } from '@hi-harness/storage';
import type { EventDecisionService, EventDeliveryReceiver } from './api.js';

export interface EventDependencies {
  storage: StorageService;
  processing?(
    tx: StorageTransaction,
    context: RequestContext,
  ): Promise<import('@hi-harness/contracts').EventProcessingSettings>;
  dispatchEvents?(
    context: RequestContext,
    input: {
      attemptId: string;
      readMaterial: import('@hi-harness/contracts').EventMaterialReader;
      instruction: string;
      signal: AbortSignal;
      submit(result: import('@hi-harness/contracts').EventDispatch): Promise<void>;
    },
  ): Promise<void>;
  /** Persist derived queue records in the same transaction as each new event. */
  onPersist?(tx: StorageTransaction, record: EventRecord): Promise<void> | void;
  /** Atomic derived writes after a complete successful Decision. */
  onDecided?(tx: StorageTransaction, record: EventRecord): Promise<void> | void;
  /** Dedicated single-event evaluation, when available. */
  decision?: EventDecisionService;
  /** Budget admission is separate from the configured decision capability. */
  canStartBackground?: import('@hi-harness/contracts').BackgroundAdmissionCheck;
  mergeWindowMs?(context: RequestContext): Promise<number>;
  /** Isolated target/admission failures retain queued work and do not block other targets. */
  onDeliveryError?(context: RequestContext, error: unknown): void;
  decisionEnabled?(context: RequestContext): Promise<boolean>;
  /** Batch dispatch keeps the first event and also supplies all events eligible for Main. */
  snapshot?(
    context: RequestContext,
    event: ReceivedEvent,
    eligibleMainEvents?: readonly ReceivedEvent[],
  ): Promise<DecisionSnapshot>;
  /** Shared routing context already contains USER.md. Undefined skips control signals. */
  memoryProfile?(
    context: RequestContext,
    event: EventRecord['received'],
    sharedRoutingContext?: boolean,
  ): Promise<string | undefined>;
  receiver?: EventDeliveryReceiver;
  /** Host policy: discard stale inbound facts before Decision, retaining history. */
  maxAgeSeconds?: number;
}
