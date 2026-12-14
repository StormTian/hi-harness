import type {
  RequestContext,
  Run,
  RunOwner,
  ContextPack,
  RuntimeEvent,
  RuntimeControlReceipt,
} from '@hi-harness/contracts';

export interface SubmitRunInput {
  owner: RunOwner;
  idempotencyKey: string;
  context: ContextPack;
  runtimeProfileId: string;
  runtimeSessionId: string;
}
/** One Run lifecycle; currently only conversation owners are supported. */
export interface ExecutionService {
  submit(context: RequestContext, input: SubmitRunInput): Promise<Run>;
  get(context: RequestContext, runId: string): Promise<Run | null>;
  cancel(context: RequestContext, runId: string): Promise<Run>;
  steer(
    context: RequestContext,
    runId: string,
    instruction: string,
  ): Promise<RuntimeControlReceipt>;
  canSteerCurrent(context: RequestContext, runId: string): Promise<boolean>;
  /** profileId is supplied from the stored Conversation Session for legacy Run records. */
  reconcile(context: RequestContext, runId: string, profileId?: string): Promise<Run>;
  respondUserInput(
    context: RequestContext,
    runId: string,
    requestId: string,
    answers: import('@hi-harness/contracts').RuntimeUserInputAnswers,
  ): Promise<void>;
  respondApproval(
    context: RequestContext,
    runId: string,
    approvalId: string,
    decision: 'allow' | 'deny' | 'allow-always',
  ): Promise<void>;
  isIdle(): boolean;
  close(): Promise<void>;
}
export interface ExecutionServiceOptions {
  storage: import('@hi-harness/storage').StorageService;
  runtimes: import('@hi-harness/runtime').ConfiguredRuntimeHost;
  onEvent(
    context: RequestContext,
    owner: RunOwner,
    runId: string,
    event: RuntimeEvent,
  ): Promise<void>;
}
