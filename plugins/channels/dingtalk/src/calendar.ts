import { createHash } from 'node:crypto';
import { ChannelError, type Event } from '@hi-harness/contracts';
import { z } from 'zod';
import { businessEvent } from './preferences.js';

const day = 86_400_000;
const resource = z
  .object({
    id: z.string().min(1),
    extendedProperties: z
      .object({
        sharedProperties: z.object({ belongCorpId: z.string().nullish() }).passthrough().nullish(),
      })
      .passthrough()
      .nullish(),
  })
  .passthrough();
const page = z.object({
  success: z.literal(true),
  result: z.object({
    events: z.array(resource),
    hasMore: z.boolean(),
    nextCursor: z.union([z.string(), z.number()]).nullish(),
  }),
});
const time = z
  .string()
  .transform((value) =>
    Date.parse(
      /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/.test(value) ? value.replace(' ', 'T') + '+08:00' : value,
    ),
  )
  .pipe(z.number().finite());
const detail = z.object({
  success: z.literal(true),
  result: resource.extend({
    createTime: time,
    updateTime: time,
    summary: z.string().nullish(),
    status: z.string(),
  }),
});
export const calendarCheckpoint = z.object({
  since: z.number().nonnegative(),
  signatures: z.record(z.string(), z.string()),
});
type Checkpoint = z.infer<typeof calendarCheckpoint>;
type Run = (args: string[]) => Promise<unknown>;

export async function calendarDetail(run: Run, id: string) {
  const reply = detail.parse(
    await run(['calendar', 'event', 'get', '--calendar-id=primary', '--id=' + id]),
  );
  if (reply.result.id !== id) throw new ChannelError('unavailable');
  return reply.result;
}

export function identifyCalendarChange(
  profile: string,
  event: Event,
  revision = Date.parse(event.timestamp),
): Event {
  const { calendar_event_id: id, event_type: kind } = event.client.detail;
  if (!id) return event;
  // 推送使用投递 ID，查询使用日程 ID；两条路径在入库前统一为同一个变更标识。
  const key = [
    'dingtalk.calendar',
    profile,
    id,
    kind,
    kind === 'eventUpdated' ? Math.floor(revision / 1000) : null,
  ];
  return { ...event, request_id: createHash('sha256').update(JSON.stringify(key)).digest('hex') };
}

export async function reconcileCalendar(options: {
  profile: string;
  corpId: string;
  until: number;
  startedAt: number;
  previous: Checkpoint | null;
  run: Run;
  publish(event: Event): Promise<void>;
  progress(): void;
}): Promise<Checkpoint> {
  const { profile, corpId, until, previous, run } = options;
  const since = previous?.since ?? Math.max(options.startedAt, until - day);
  const signatures: Record<string, string> = {};
  const cursors = new Set<string>();
  let cursor: string | undefined;
  do {
    const data = page.parse(
      await run([
        'calendar',
        'event',
        'list',
        '--calendar-id=primary',
        '--start=' + new Date(until - 7 * day).toISOString(),
        '--end=' + new Date(until + 30 * day).toISOString(),
        '--limit=100',
        ...(cursor ? ['--cursor=' + cursor] : []),
      ]),
    ).result;
    for (const item of data.events) {
      // 同一人的主日历可在多份授权中出现，已标明归属组织的日程只由该组织采集。
      const owner = item.extendedProperties?.sharedProperties?.belongCorpId;
      if (owner && owner !== corpId) continue;
      const key = createHash('sha256').update(item.id).digest('hex');
      const signature = createHash('sha256').update(JSON.stringify(item)).digest('hex');
      if (signatures[key] === signature) continue;
      signatures[key] = signature;
      if (previous?.signatures[key] === signature) continue;
      const current = await calendarDetail(run, item.id);
      const currentOwner = current.extendedProperties?.sharedProperties?.belongCorpId;
      if (currentOwner && currentOwner !== corpId) continue;
      async function emit(kind: string, at: number) {
        if (at < since) return;
        const event = businessEvent('calendar', profile, {
          type: 'user_calendar_event_changed',
          event_id: item.id,
          biz_id: item.id,
          timestamp: at,
          change_type: kind,
          calendar_event_id: item.id,
          calendar_id: 'primary',
          title: current.summary ?? undefined,
        });
        await options.publish(identifyCalendarChange(profile, event));
      }
      if (current.status === 'cancelled' || current.status === 'canceled')
        await emit('eventCancelled', current.updateTime);
      else {
        if (!previous?.signatures[key]) await emit('eventCreated', current.createTime);
        if (current.updateTime > current.createTime) await emit('eventUpdated', current.updateTime);
      }
      options.progress();
    }
    options.progress();
    if (!data.hasMore) break;
    cursor = String(data.nextCursor ?? '');
    if (!cursor || cursors.has(cursor)) throw new ChannelError('unavailable');
    cursors.add(cursor);
  } while (cursor);
  // 列表中消失的日程可能只是移出时间窗口，不据此发布取消事件。
  return { since, signatures };
}
