import { serveChannelWorker } from '@hi-harness/plugin-sdk/channel-worker';
import type { FeishuIdentity } from './cli.js';
import { collectDocs } from './docs.js';
import { collectMail } from './mail.js';
import { collectIm } from './im.js';
import { collectNotices } from './notices.js';

serveChannelWorker(async (value, run) => {
  const input = value as {
    groupId: 'im' | 'docs' | 'notices' | 'mail';
    identity: FeishuIdentity;
    connectedAt: number;
  };
  if (input.groupId === 'mail') return collectMail(input.identity, input.connectedAt, run);
  if (input.groupId === 'im') return collectIm(input, run);
  if (input.groupId === 'notices') return collectNotices(input.identity, run);
  return collectDocs(input, run);
});
