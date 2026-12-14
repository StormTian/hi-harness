import type { RequestContext, ContextPack, RunOwner } from '@hi-harness/contracts';
export interface CompileContextInput {
  owner: RunOwner;
  sourceRefs: readonly string[];
  baseCheckpointVersion?: number;
  tokenBudget: number;
}
export interface ContextService {
  compile(context: RequestContext, input: CompileContextInput): Promise<ContextPack>;
  acknowledge(
    context: RequestContext,
    input: { bindingId: string; contextId: string; acceptedThroughSeq?: number },
  ): Promise<void>;
}
