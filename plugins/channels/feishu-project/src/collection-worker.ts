import { ChannelError, type JsonValue } from '@hi-harness/contracts';
import { serveChannelWorker } from '@hi-harness/plugin-sdk/channel-worker';
import { diffSpaceSnapshots, parseCheckpoint, type WorkItemSnapshot } from './diff-engine.js';

interface WorkerInput {
  readonly groupId: 'work_items';
}

interface WatchSpaceSummary {
  readonly projectKey: string;
  readonly filter: string;
  readonly label?: string;
}

interface FetchSpaceResponse {
  readonly structured: boolean;
  readonly items: readonly WorkItemSnapshot[];
  readonly reason?: string;
}

serveChannelWorker(async (value, run) => {
  const input = value as WorkerInput;
  if (input.groupId !== 'work_items') return;

  run.signal.throwIfAborted();
  run.progress('loading_config');
  const spaces = (await run.request('watchedSpaces', undefined)) as readonly WatchSpaceSummary[];
  if (!spaces.length) {
    run.progress('idle', { spaces: 0, events: 0 });
    return;
  }

  let checkpoint = parseCheckpoint(
    (await run.request('checkpoint', undefined)) as JsonValue | null,
  );
  let failed = 0;
  let totalEvents = 0;
  let totalItems = 0;

  for (const space of spaces) {
    run.signal.throwIfAborted();
    run.progress('fetching_space', { spaces: spaces.length, items: totalItems });
    const fetched = (await run.request('fetchSpace', space.projectKey)) as FetchSpaceResponse;
    if (!fetched.structured) {
      failed++;
      run.progress('sync_failed', { spaces: spaces.length });
      continue;
    }

    totalItems += fetched.items.length;
    const diffed = diffSpaceSnapshots({
      checkpoint,
      projectKey: space.projectKey,
      filter: space.filter,
      ...(space.label ? { watchedLabel: space.label } : {}),
      items: fetched.items,
    });

    if (diffed.events.length > 0) {
      run.signal.throwIfAborted();
      await run.commit({ events: diffed.events });
      totalEvents += diffed.events.length;
    }

    checkpoint = diffed.nextCheckpoint;
    run.signal.throwIfAborted();
    await run.commit({ checkpoint: checkpoint as unknown as JsonValue });
  }

  if (failed) throw new ChannelError('unavailable');
  run.progress('completed', { spaces: spaces.length, items: totalItems, events: totalEvents });
});
