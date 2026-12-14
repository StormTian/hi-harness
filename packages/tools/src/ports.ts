import type { SqliteStorageHandle } from '@hi-harness/storage';

/** Goal 工具只需要这三组存储操作；由 bootstrap 注入已打开的存储。 */
export type GoalToolStorage = Pick<SqliteStorageHandle, 'goals' | 'tasks' | 'goalProgress'>;
