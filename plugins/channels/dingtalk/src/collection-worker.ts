import { serveChannelWorker } from '@hi-harness/plugin-sdk/channel-worker';
import { collectMessages } from './messages.js';

serveChannelWorker((input, run) =>
  collectMessages(input as Parameters<typeof collectMessages>[0], run),
);
