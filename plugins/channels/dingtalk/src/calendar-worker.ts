import { serveChannelWorker } from '@hi-harness/plugin-sdk/channel-worker';
import { calendarCheckpoint, reconcileCalendar } from './calendar.js';

serveChannelWorker(async (input, ctx) => {
  const params = input as { profile: string; corpId: string; until: number; startedAt: number };
  const previous = calendarCheckpoint.nullable().parse(await ctx.request('checkpoint'));
  const checkpoint = await reconcileCalendar({
    ...params,
    previous,
    run: (args) => ctx.request('query', args),
    publish: async (event) => {
      await ctx.commit({ event });
    },
    progress: () => ctx.progress('calendar.scan'),
  });
  await ctx.commit({ checkpoint });
});
