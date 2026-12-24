import type { DataScope } from './common.js';
import type { Task } from './task.js';

/** Current business state supplied when compiling a Goal conversation. */
export interface GoalContext {
  goal: Goal;
  tasks: readonly Task[];
  progress: readonly GoalProgress[];
}

/** Frozen Goal values and entity revisions used to qualify relative updates. */
export interface GoalContextSnapshot {
  goalId: string;
  revision: number;
  definition: Pick<Goal, 'title' | 'kind' | 'state' | 'domain' | 'description'>;
  rules: readonly string[];
  doneWhen: readonly string[];
  tasks: readonly (Pick<
    Task,
    'taskId' | 'revision' | 'title' | 'description' | 'doneWhen' | 'blockedBy'
  > &
    /** Snapshots frozen before worker/checkAt/dueAt existed omit them; those tasks were Agent-driven and untimed. */
    Partial<Pick<Task, 'worker' | 'checkAt' | 'dueAt' | 'state' | 'confirmation'>>)[];
  progress: readonly (Pick<GoalProgress, 'progressId' | 'recordedAt' | 'summary' | 'content'> &
    Partial<Pick<GoalProgress, 'kind' | 'taskId' | 'evidenceRefs'>>)[];
}

/** Explicit desktop request to start an ongoing Goal; ownership and home chat are host-bound. */
export interface FollowGoalInput {
  title: string;
  description: string;
  rules: readonly string[];
}

export interface Goal {
  scope: DataScope;
  goalId: string;
  goalSessionId: string;
  homeConversationId: string;
  ownerPrincipalId: string;
  title: string;
  description: string;
  /** 未指定领域时为 null；预留给领域上下文，目前不触发额外行为。 */
  domain: string | null;
  kind:
    | 'outcome' // 结果型目标，有明确完成条件。
    | 'ongoing'; // 持续关注型目标，不因一轮执行结束而完成。
  doneWhen: readonly string[];
  rules: readonly string[];
  createdAt: string;
  updatedAt: string;
  revision: number;
  generation: number;
  /**
   * 目标生命周期，只通过显式编辑改变。创建即 active；
   * active → paused/achieved/cancelled，paused → active/cancelled，achieved 与 cancelled 为终态。
   */
  state:
    | 'active' // 已启用持续跟进，不表示此刻一定有 Run 执行。
    | 'paused' // 暂停推进；不代表在途执行已经中断。
    | 'achieved' // 调用方确认已达成。
    | 'cancelled'; // 已放弃，不代表达成。
}

/** 上层持久编排状态，不是 Agent Runtime 的原生会话。 */
export interface GoalSession {
  /** 产品服务生成的稳定身份，不是底层 Runtime 的 nativeSessionId。 */
  goalSessionId: string;
  goalId: string;
  /** 预留为 0，计划版本规则尚未启用。 */
  planVersion: number;
  /** 保存点版本；保存内容与恢复协议尚未实现。 */
  checkpointVersion: number;
  /** 预留推进轮次引用，当前不使用。 */
  currentRoundId?: string;
  /** 目前初始化为空，尚未接入事件接收与处理确认。 */
  pendingEventIds: readonly string[];
  /** 协调会话状态草案；当前只初始化 idle，尚无状态流转实现。 */
  state:
    | 'idle' // 当前没有推进工作。
    | 'planning' // 正在制定或调整推进计划，不表示存在独立 Plan 实体。
    | 'running' // 正在执行本轮推进工作。
    | 'waiting' // 等待事件、用户输入或执行结果。
    | 'paused'; // 协调推进已暂停。
}

/** 进展里的指标卡片，仅用于展示，不进入上下文。 */
export interface ProgressCard {
  title: string;
  metrics: readonly { label: string; value: string; target: string; note: string }[];
}

/**
 * 只追加的进展记录；不改变所关联对象的定义或状态，更正以新记录追加。
 * subject 为空表示不挂任何对象；goalId 仅在关联 Goal 时存在，供旧调用方读取。
 */
export type ProgressKind = 'update' | 'risk' | 'insight';

export interface GoalProgress {
  /** Stable publication order on goal-only timeline pages. */
  seq?: number;
  progressId: string;
  subject: { type: 'goal'; id: string };
  summary: string;
  content: string;
  recordedAt: string;
  actor: { type: 'user' | 'agent' | 'system'; id: string };
  runId?: string;
  evidenceRefs: readonly string[];
  card?: ProgressCard;
  /** Defaults to update when metadata is missing. */
  kind?: ProgressKind;
  /** Validated emoji. Risks always use the warning symbol. */
  emoji?: string;
  /** Optional task within the same goal. Global feed visibility is unchanged. */
  taskId?: string;
  /** 迁移前的旧进展，只读保留在目标时间线，不进入动态、配额或上下文。 */
  legacy?: true;
  /** 查询时关联出的对象标题，不落库；对象已删除时缺省。 */
  subjectTitle?: string;
}

/** 同一数组一次只允许一种操作，序号基于 expectedRevision，从 1 开始。 */
export type StringListEdit =
  | { append: readonly string[]; replace?: never; remove?: never }
  | { replace: readonly { number: number; text: string }[]; append?: never; remove?: never }
  | { remove: readonly number[]; append?: never; replace?: never };

export interface GoalPatch {
  title?: string;
  description?: string;
  domain?: string | null;
  rules?: StringListEdit;
  doneWhen?: StringListEdit;
  state?: Goal['state'];
}

/** Fields returned by goals_list; goals_get returns the full Goal. */
export type GoalSummary = Pick<
  Goal,
  'goalId' | 'title' | 'description' | 'kind' | 'domain' | 'state' | 'revision'
>;

export const goalTitleLimit = 120;
