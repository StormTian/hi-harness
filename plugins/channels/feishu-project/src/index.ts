export { channelPlugin, manifest, watchSpaceFilter } from './deployment.js';
export { settingsPlugin } from './settings.js';
export {
  createFeishuProjectStore,
  describeFeishuProjectAccount,
  feishuProjectConfigSchema,
  feishuProjectSecretsPatchSchema,
  resolveStdioSecrets,
  watchedSpaceSchema,
  type FeishuProjectConfig,
  type FeishuProjectSecrets,
  type FeishuProjectSecretsPatch,
  type WatchedSpace,
} from './config.js';
export {
  buildWorkItemEvent,
  computeWorkItemDigest,
  diffSpaceSnapshots,
  emptyCheckpoint,
  parseCheckpoint,
  snapshotKey,
  type FeishuProjectCheckpoint,
  type WorkItemChangeKind,
  type WorkItemSnapshot,
} from './diff-engine.js';
export {
  fetchWatchedSpaceViaMcp,
  normalizeWorkItemRecord,
  parseFeishuProjectWebhook,
  selectSyncToolName,
  type SpaceSyncResult,
} from './sync-adapter.js';
