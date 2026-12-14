import type {
  ModelTokenUsage,
  ModelUsageSource,
  ModelObservationReader,
  ModelUsageCall,
  ModelUsageOperation,
  ModelUsageOperationQuery,
  PromptCapture,
  PromptCaptureSettings,
  PromptCaptureSource,
  ModelUsageScenario,
  ModelUsageStage,
  ModelUsageReader,
  ModelUsageTotals,
  RequestContext,
  BackgroundBudgetUsage,
} from '@hi-harness/contracts';

export interface UsageIdentity {
  id: string;
  scenario: ModelUsageScenario;
  sessionId: string;
  title: string;
  model?: string;
  provider?: string;
  /** Run start time, or the start of an independent model operation. */
  occurredAt?: string;
  source?: ModelUsageSource;
}
export interface UsageObservation extends UsageIdentity {
  occurredAt: string;
  sequence: number;
  usage?: ModelTokenUsage;
}
export interface UsageAggregate {
  stage: ModelUsageStage;
  date: string;
  scenario: ModelUsageScenario;
  sessionId: string;
  title: string;
  model: string | null;
  provider: string | null;
  totals: ModelUsageTotals;
}
export interface ModelUsageStore {
  /** Scalar, account-wide totals for one budget cycle, without materializing report groups. */
  accountTotals(
    context: RequestContext,
    start: string,
    end: string,
  ): Promise<Record<ModelUsageSource, BackgroundBudgetUsage>>;
  upsert(context: RequestContext, observation: UsageObservation): Promise<void>;
  recordCall(context: RequestContext, observationId: string, call: ModelUsageCall): Promise<void>;
  operations(
    context: RequestContext,
    start: string,
    end: string,
    filters: Pick<ModelUsageOperationQuery, 'scenario' | 'sessionId' | 'stage'>,
  ): Promise<{ items: ModelUsageOperation[]; hasMore: boolean }>;
  aggregate(
    context: RequestContext,
    start: string,
    end: string,
    utcOffsetMinutes: number,
    filter?: { source?: ModelUsageSource; allAgents?: boolean },
  ): Promise<UsageAggregate[]>;
}
export interface PromptCaptureStore {
  settings(context: RequestContext, enabled?: boolean): Promise<PromptCaptureSettings>;
  record(
    context: RequestContext,
    observationId: string,
    source: PromptCaptureSource,
    content: () => Record<string, string>,
    capturedAt?: string,
    captureId?: string,
  ): Promise<void>;
  prompt(context: RequestContext, id: string): Promise<PromptCapture>;
}
export interface ModelUsageService extends ModelUsageReader, ModelObservationReader {
  capturePrompt(
    context: RequestContext,
    id: string,
    source: PromptCaptureSource,
    content: () => Record<string, string>,
    capturedAt?: string,
    captureId?: string,
  ): Promise<void>;
  isPromptRetentionEnabled(context: RequestContext): Promise<boolean>;
  recordCall(context: RequestContext, observationId: string, call: ModelUsageCall): Promise<void>;
  /** A stable identity plus monotonic sequence replaces cumulative snapshots; never adds them. */
  record(
    context: RequestContext,
    observation: UsageIdentity & { sequence: number; usage?: ModelTokenUsage },
  ): Promise<void>;
  /** Observe a single model operation without changing its result, exception or execution count. */
  observe<T>(
    context: RequestContext,
    identity: UsageIdentity,
    operation: () => Promise<T>,
  ): Promise<T>;
}
