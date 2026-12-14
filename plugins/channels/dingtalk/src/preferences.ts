import { createHash } from 'node:crypto';
import { z } from 'zod';
import { ChannelError, type Event } from '@hi-harness/contracts';
import { directKey, groupKey } from './messages.js';

export const subscriptions = {
  im: { [directKey]: ['单聊消息', 'Direct messages'], [groupKey]: ['群聊消息', 'Group messages'] },
  mail: { inbox: ['收件箱新邮件', 'New inbox mail'] },
  oa: {
    user_oa_approval_task_created: ['任务创建', 'Task created'],
    user_oa_approval_task_finished: ['任务完成', 'Task completed'],
    user_oa_approval_task_redirected: ['任务转交', 'Task transferred'],
    user_oa_approval_instance_started: ['审批单发起', 'Approval started'],
    user_oa_approval_instance_cc: ['审批单抄送', 'Approval copied to me'],
    user_oa_approval_instance_terminated: ['审批单终止', 'Approval terminated'],
    user_oa_approval_instance_finished: ['审批单完成', 'Approval completed'],
  },
  todo: {
    user_todo_task_create: ['待办创建', 'Task created'],
    user_todo_task_update: ['待办更新（含完成）', 'Task updated or completed'],
    user_todo_task_delete: ['待办删除', 'Task deleted'],
  },
  calendar: {
    eventCreated: ['日程创建或新增邀请', 'Event created or invited'],
    eventUpdated: ['日程修改', 'Event updated'],
    eventCancelled: ['日程取消', 'Event cancelled'],
  },
};
export const permissions = {
  im: {
    dingtalk_chat_list: ['查看会话列表', 'List chats'],
    dingtalk_chat_messages: ['读取聊天记录', 'Read chat history'],
    dingtalk_chat_send: ['发送聊天消息', 'Send chat messages'],
  },
  mail: {
    dingtalk_mail_list: ['搜索邮件摘要', 'Search email summaries'],
    dingtalk_mail_read: ['读取邮件正文', 'Read email bodies'],
    dingtalk_mail_send: ['发送邮件', 'Send email'],
  },
  doc: {
    dingtalk_doc_search: ['搜索文档', 'Search documents'],
    dingtalk_doc_read: ['读取文档正文', 'Read documents'],
  },
};
export type Group = keyof typeof subscriptions;
export type Section = 'subscriptions' | 'permissions';
export const preferenceSchema = z.strictObject({
  subscriptions: z.record(z.string(), z.number().nonnegative().int().nullable()),
  permissions: z.record(z.string(), z.boolean()),
});
export type Preferences = z.infer<typeof preferenceSchema>;
export const editSchema = z.strictObject({
  account: z.string(),
  id: z.string(),
  enabled: z.boolean(),
});

export function enabledSince(prefs: Preferences, key: string) {
  const value = prefs.subscriptions[key];
  return value === undefined ? 0 : value;
}
export function optionsFor(section: Section, prefs: Preferences) {
  const groups = section === 'subscriptions' ? subscriptions : permissions;
  return Object.entries(groups).map(([group, entries]) => ({
    group,
    options: Object.entries(entries).map(([id, label]) => ({
      id,
      label: label as string[],
      enabled:
        section === 'subscriptions'
          ? enabledSince(prefs, id) !== null
          : prefs.permissions[id] !== false,
    })),
  }));
}

const business = z.object({
  type: z.string(),
  event_id: z.string().min(1),
  timestamp: z.number().int().positive(),
  create_time: z.number().int().nonnegative().optional(),
  update_time: z.number().int().nonnegative().optional(),
  delete_time: z.number().int().nonnegative().optional(),
  finish_time: z.number().int().nonnegative().optional(),
  cc_time: z.number().int().nonnegative().optional(),
  event_time: z.number().int().positive().optional(),
  biz_id: z.string().min(1).optional(),
  change_type: z.string().optional(),
  process_instance_id: z.string().optional(),
  task_id: z.string().optional(),
  calendar_event_id: z.string().optional(),
  calendar_id: z.string().optional(),
  title: z.string().optional(),
  subject: z.string().optional(),
  status: z.string().optional(),
  result: z.string().optional(),
  status_stage: z.number().optional(),
});
export function businessEvent(
  group: 'oa' | 'todo' | 'calendar',
  profile: string,
  input: unknown,
): Event {
  const v = business.parse(input);
  const kind = group === 'calendar' ? v.change_type : v.type;
  const id = group === 'calendar' ? v.biz_id : v.event_id;
  if (
    !kind ||
    !Object.hasOwn(subscriptions[group], kind) ||
    !id ||
    (group === 'calendar' && v.type !== 'user_calendar_event_changed')
  )
    throw new ChannelError('invalid_input');
  const app = 'dingtalk.' + group;
  const description = (subscriptions[group] as Record<string, string[]>)[kind]![0]!;
  const baseTime = v.event_time || v.timestamp;
  let at = baseTime;
  let identity: (string | number)[] = [profile, app, id];
  if (group === 'todo' && v.task_id) {
    at =
      (kind === 'user_todo_task_create'
        ? v.create_time
        : kind === 'user_todo_task_update'
          ? v.update_time
          : v.delete_time) || baseTime;
    identity = [profile, app, kind, v.task_id];
    if (kind === 'user_todo_task_update') identity.push(at);
  }
  if (group === 'oa' && v.process_instance_id) {
    const task = kind.startsWith('user_oa_approval_task_');
    if (kind.endsWith('_cc')) at = v.cc_time || baseTime;
    else if (kind.endsWith('_started') || kind.endsWith('_created')) at = v.create_time || baseTime;
    else at = v.finish_time || baseTime;
    if (!task || v.task_id) {
      identity = [profile, app, kind, v.process_instance_id];
      if (task) identity.push(v.task_id!);
      if (kind.endsWith('_cc')) identity.push(at);
    }
  }
  return {
    request_id: createHash('sha256').update(JSON.stringify(identity)).digest('hex'),
    timestamp: new Date(at).toISOString(),
    client: {
      os: 'service',
      app,
      detail: {
        event_type: kind,
        event_id: v.event_id,
        ...(v.biz_id ? { biz_id: v.biz_id } : {}),
        ...(v.task_id ? { task_id: v.task_id } : {}),
        ...(v.process_instance_id ? { process_instance_id: v.process_instance_id } : {}),
        ...(v.calendar_event_id ? { calendar_event_id: v.calendar_event_id } : {}),
        ...(v.calendar_id ? { calendar_id: v.calendar_id } : {}),
      },
    },
    body: {
      title: v.title || v.subject || description,
      text: description,
      ...(v.status ? { status: v.status } : {}),
      ...(v.result ? { result: v.result } : {}),
      ...(v.status_stage === undefined ? {} : { status_stage: v.status_stage }),
    },
  };
}
