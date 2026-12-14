import type { SqliteStorageHandle } from '@hi-harness/storage';

/** Goal 查询只读取这三组存储操作。 */
export type GoalQueryStorage = Pick<SqliteStorageHandle, 'goals' | 'tasks' | 'goalProgress'>;
