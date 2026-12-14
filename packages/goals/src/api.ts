import type {
  Goal,
  GoalPatch,
  GoalSession,
  RequestContext,
  Page,
  PageQuery,
  RunResult,
} from '@hi-harness/contracts';
export interface CreateGoalInput {
  title: string;
  description: string;
  kind: Goal['kind'];
  homeConversationId: string;
  domain?: string | null;
  rules?: readonly string[];
  doneWhen?: readonly string[];
}
export interface UpdateGoalInput {
  goalId: string;
  expectedRevision: number;
  patch: GoalPatch;
}
export interface GoalService {
  /** TODO: 在业务实现中接入协调上下文与 Runtime 会话绑定；当前存储仅创建 GoalSession 身份记录。 */
  create(context: RequestContext, input: CreateGoalInput): Promise<Goal>;
  update(context: RequestContext, input: UpdateGoalInput): Promise<Goal>;
  list(context: RequestContext, query: PageQuery): Promise<Page<Goal>>;
  advance(
    context: RequestContext,
    input: { goalId: string; eventIds: readonly string[]; decisionId: string },
  ): Promise<GoalSession>;
  acceptRunResult(context: RequestContext, result: RunResult): Promise<void>;
}
