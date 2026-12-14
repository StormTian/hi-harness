import type {
  EventTarget,
  Page,
  PageQuery,
  RequestContext,
  Schedule,
  ScheduleFields,
  SchedulePatch,
  ScheduleSource,
} from '@hi-harness/contracts';

export interface CreateScheduleInput extends ScheduleFields {
  operationId: string;
  source: ScheduleSource;
}
export interface ScheduleQuery extends PageQuery {
  state?: Schedule['state'] | 'all';
  goalId?: string;
  groupForDisplay?: boolean;
}
export interface ScheduledDelivery {
  scheduleId: string;
  scheduleVersion: number;
  requestId: string;
  plannedAt: string;
  timezone?: string;
  instruction: string;
  source: ScheduleSource;
  target: EventTarget;
  sessionPolicy: 'fresh' | 'reuse';
  latestStartAt?: number;
}
/** Volatile callbacks restored by their owning business facts, sharing one bounded clock. */
export interface SchedulerClock {
  schedule(context: RequestContext, key: string, at: number, run: () => Promise<void>): void;
  cancel(context: RequestContext, key: string): void;
}
export interface SchedulerService {
  readonly clock: SchedulerClock;
  resume(context: RequestContext, target?: EventTarget): Promise<void>;
  close(): Promise<void>;
  create(context: RequestContext, input: CreateScheduleInput): Promise<Schedule>;
  list(context: RequestContext, query: ScheduleQuery): Promise<Page<Schedule>>;
  get(context: RequestContext, scheduleId: string): Promise<Schedule>;
  findByOperationId(context: RequestContext, operationId: string): Promise<Schedule | undefined>;
  update(
    context: RequestContext,
    scheduleId: string,
    expectedVersion: number,
    patch: SchedulePatch,
  ): Promise<Schedule>;
  cancel(context: RequestContext, scheduleId: string, expectedVersion: number): Promise<Schedule>;
  delete(context: RequestContext, scheduleId: string, expectedVersion: number): Promise<void>;
  processDue(context: RequestContext): Promise<void>;
}
