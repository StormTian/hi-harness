import { serveChannelWorker } from '@hi-harness/plugin-sdk/channel-worker';
import { z } from 'zod';
import { reconcileTodo, reconcileApproval, type WorkGroup, type WorkScan } from './work-items.js';

serveChannelWorker(async (input, ctx) => {
  const params = input as {
    group: WorkGroup;
    profile: string;
    userId: string;
    selected: string[];
    until: number;
  };
  const { startedAt, through } = z
    .object({ startedAt: z.number(), through: z.number() })
    .parse(await ctx.request('checkpoint'));
  const scan: WorkScan = {
    ...params,
    since: Math.max(startedAt, through - 60_000),
    run: (args) => ctx.request('query', args),
    publish: async (event) => {
      await ctx.commit({ event });
    },
    progress: () => ctx.progress(params.group + '.scan'),
  };
  if (params.group === 'oa') await reconcileApproval(scan);
  else await reconcileTodo(scan);
  await ctx.commit({ checkpoint: { startedAt, through: Math.max(params.until, through) } });
});
