import { ChannelError, type Event } from '@hi-harness/contracts';
import { z } from 'zod';
import { businessEvent } from './preferences.js';

const id = z.union([z.string().min(1), z.number().int().transform(String)]);
const millis = z
  .union([z.number(), z.string().min(1)])
  .transform((value) => {
    if (typeof value === 'number' || /^\d+$/.test(value)) return Number(value);
    const local = /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/.test(value);
    return Date.parse(local ? value.replace(' ', 'T') + '+08:00' : value);
  })
  .pipe(z.number().int().nonnegative());
const todoPage = z.object({
  success: z.literal(true),
  result: z.object({
    hasMore: z.boolean(),
    todoCards: z.array(z.object({ taskId: id, createdTime: millis, subject: z.string() })),
  }),
});
const todoDetail = z.object({
  success: z.literal(true),
  result: z.object({
    todoDetailModel: z.object({
      taskId: id,
      subject: z.string(),
      createdTime: millis,
      modifiedTime: millis,
      isDone: z.boolean(),
    }),
  }),
});
const oaRow = z.object({
  processInstanceId: id,
  title: z.string().nullish(),
  processInstanceTitle: z.string().nullish(),
  processCreateTime: millis.nullish(),
  createTime: millis.nullish(),
  finishTime: millis.nullish(),
  status: z.union([z.string(), z.number()]).nullish(),
  ccTime: millis.nullish(),
  taskId: id.nullish(),
  taskCreateTime: millis.nullish(),
});
const oaPage = z.object({
  success: z.literal(true),
  result: z.object({
    values: z.array(oaRow),
    hasMore: z.boolean().optional(),
  }),
});
const task = z.object({
  taskId: id,
  userId: id.nullish(),
  createTime: millis.nullish(),
  finishTime: millis.nullish(),
  result: z.string().nullish(),
});
const record = z.object({
  taskId: id.nullish(),
  userId: id.nullish(),
  type: z.string().nullish(),
  operationType: z.string().nullish(),
  date: millis.nullish(),
  operationTime: millis.nullish(),
  ccUserIds: z.array(id).nullish(),
});
const approvalDetail = z.object({
  success: z.literal(true),
  result: z.object({
    processInstanceId: id.nullish(),
    createTime: millis.nullish(),
    finishTime: millis.nullish(),
    status: z.union([z.string(), z.number()]).nullish(),
    tasks: z.array(task).nullish(),
    operationRecords: z.array(record).nullish(),
  }),
});
const approvalRecords = z.object({
  success: z.literal(true),
  result: z.union([
    z.array(record),
    z.object({ operationRecords: z.array(record) }).transform((r) => r.operationRecords),
    z.object({ values: z.array(record) }).transform((r) => r.values),
  ]),
});
export type WorkGroup = 'todo' | 'oa';
export type WorkScan = {
  profile: string;
  userId: string;
  selected: string[];
  since: number;
  until: number;
  run(args: string[]): Promise<unknown>;
  publish(event: Event): Promise<void>;
  progress(): void;
};
type Fields = {
  task_id?: string;
  process_instance_id?: string;
  subject?: string;
  title?: string;
  status?: string;
};
async function emit(
  o: WorkScan,
  group: WorkGroup,
  kind: string,
  at: number | null | undefined,
  fields: Fields,
) {
  if (!at || at < o.since || at > o.until || !o.selected.includes(kind)) return;
  await o.publish(
    businessEvent(group, o.profile, {
      ...fields,
      type: kind,
      timestamp: at,
      event_id: fields.task_id ?? fields.process_instance_id,
    }),
  );
}

async function pages<T>(
  read: (page: number) => Promise<{ rows: T[]; more: boolean | undefined }>,
  key: (row: T) => string,
  visit: (row: T) => Promise<void>,
  progress: () => void,
) {
  const seen = new Set<string>();
  for (let page = 1; ; page++) {
    const { rows, more } = await read(page);
    const fingerprint = JSON.stringify(rows.map(key));
    if (seen.has(fingerprint) || (!rows.length && more)) throw new ChannelError('unavailable');
    seen.add(fingerprint);
    for (const row of rows) {
      await visit(row);
      progress();
    }
    progress();
    if (more === false || !rows.length) return;
    // 部分审批列表仅在终页返回空数组；非空且未指明终态时继续翻页。
  }
}

export async function reconcileTodo(o: WorkScan) {
  if (!o.selected.some((k) => k === 'user_todo_task_create' || k === 'user_todo_task_update'))
    return;
  const seen = new Set<string>();
  for (const done of [false, true]) {
    await pages(
      async (page) => {
        const { result } = todoPage.parse(
          await o.run([
            'todo',
            'task',
            'list',
            '--role-types=creator,executor,participant',
            '--status=' + done,
            '--size=20',
            '--page=' + page,
          ]),
        );
        return { rows: result.todoCards, more: result.hasMore };
      },
      (row) => row.taskId,
      async (row) => {
        if (seen.has(row.taskId)) return;
        seen.add(row.taskId);
        await emit(o, 'todo', 'user_todo_task_create', row.createdTime, {
          task_id: row.taskId,
          subject: row.subject,
        });
        if (!o.selected.includes('user_todo_task_update')) return;
        const detail = todoDetail.parse(
          await o.run(['todo', 'task', 'get', '--task-id=' + row.taskId]),
        ).result.todoDetailModel;
        if (detail.taskId !== row.taskId) throw new ChannelError('unavailable');
        const fields = { task_id: detail.taskId, subject: detail.subject };
        if (detail.modifiedTime > detail.createdTime)
          await emit(o, 'todo', 'user_todo_task_update', detail.modifiedTime, {
            ...fields,
            status: detail.isDone ? 'completed' : 'open',
          });
      },
      o.progress,
    );
  }
}

export async function reconcileApproval(o: WorkScan) {
  const prefix = 'user_oa_approval_';
  const selected = (suffix: string) => o.selected.includes(prefix + suffix);
  const wantsTasks = o.selected.some((k) => k.startsWith(prefix + 'task_'));
  for (const role of ['submitted', 'cc', 'pending', 'executed'] as const) {
    if (
      role === 'submitted' &&
      !['instance_started', 'instance_finished', 'instance_terminated'].some(selected)
    )
      continue;
    if (role === 'cc' && !selected('instance_cc')) continue;
    if ((role === 'pending' || role === 'executed') && !wantsTasks) continue;
    await pages(
      async (page) => {
        const { result } = oaPage.parse(
          await o.run(['oa', 'approval', 'list-' + role, '--page=' + page, '--limit=20']),
        );
        return { rows: result.values, more: result.hasMore };
      },
      (row) => JSON.stringify([row.processInstanceId, row.taskId]),
      async (row) => {
        const instance = row.processInstanceId;
        const fields = {
          process_instance_id: instance,
          title: row.title ?? row.processInstanceTitle ?? '',
        };
        const send = (suffix: string, at: number | null | undefined, taskId?: string) =>
          emit(o, 'oa', prefix + suffix, at, { ...fields, ...(taskId ? { task_id: taskId } : {}) });
        if (role === 'cc' && row.ccTime) {
          await send('instance_cc', row.ccTime);
          return;
        }
        if (role === 'submitted') {
          const started = row.processCreateTime ?? row.createTime;
          await send('instance_started', started);
          if (started && !selected('instance_finished') && !selected('instance_terminated')) return;
          const status = String(row.status).toUpperCase();
          if (started && row.finishTime && (status === 'COMPLETED' || status === 'TERMINATED')) {
            await send(
              status === 'COMPLETED' ? 'instance_finished' : 'instance_terminated',
              row.finishTime,
            );
            return;
          }
        }
        if (role === 'pending' || role === 'executed') {
          if (row.taskId) await send('task_created', row.taskCreateTime, row.taskId);
        }
        const args = ['--instance-id=' + instance];
        const info = approvalDetail.parse(
          await o.run(['oa', 'approval', 'detail', ...args]),
        ).result;
        if (info.processInstanceId && info.processInstanceId !== instance)
          throw new ChannelError('unavailable');
        if (role === 'submitted') {
          if (!(row.processCreateTime ?? row.createTime))
            await send('instance_started', info.createTime);
          const status = String(info.status ?? row.status).toUpperCase();
          const end = info.finishTime ?? row.finishTime;
          if (status === 'COMPLETED') await send('instance_finished', end);
          if (status === 'TERMINATED') await send('instance_terminated', end);
          return;
        }
        const ownTaskIds = new Set<string>();
        if (row.taskId) ownTaskIds.add(row.taskId);
        for (const t of info.tasks ?? []) {
          if (role === 'cc' || (t.userId ? t.userId !== o.userId : t.taskId !== row.taskId))
            continue;
          ownTaskIds.add(t.taskId);
          await send('task_created', t.createTime, t.taskId);
          const result = (t.result ?? '').toUpperCase();
          if (['REDIRECT', 'REDIRECTED', 'TRANSFER'].includes(result))
            await send('task_redirected', t.finishTime, t.taskId);
          else if (['AGREE', 'REFUSE'].includes(result))
            await send('task_finished', t.finishTime, t.taskId);
        }
        if (role !== 'cc' && !selected('task_redirected') && !selected('task_finished')) return;
        const records =
          info.operationRecords ??
          approvalRecords.parse(await o.run(['oa', 'approval', 'records', ...args])).result;
        for (const r of records) {
          const op = (r.operationType ?? r.type ?? '').toUpperCase();
          const at = r.operationTime ?? r.date;
          if (role === 'cc') {
            // 实例里可能有多次抄送，只接受明确属于当前用户的抄送记录。
            if (op === 'CC' && r.ccUserIds?.includes(o.userId)) await send('instance_cc', at);
          } else if (r.taskId && (r.userId ? r.userId === o.userId : ownTaskIds.has(r.taskId))) {
            if (['REDIRECT_TASK', 'REDIRECT', 'REDIRECTED', 'TRANSFER'].includes(op))
              await send('task_redirected', at, r.taskId);
            if (['AGREE', 'REFUSE', 'EXECUTE_TASK_NORMAL'].includes(op))
              await send('task_finished', at, r.taskId);
          }
        }
      },
      o.progress,
    );
  }
}
