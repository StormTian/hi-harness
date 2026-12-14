export type * from './api.js';
export { notifyGoal } from './goal-notification.js';
export {
  createGoalUpdateService,
  type GoalUpdateService,
  type GoalUpdateServiceDeps,
} from './goal-updates.js';
export {
  classifyImageTarget,
  scanProgressInlineImages,
  projectProgressMarkdownForClient,
  projectProgressPreviewText,
  toAuthorizedRelativePath,
  sniffSafeImageMimeType,
} from './progress-inline-images.js';

export { createAttentionReader } from './checkpoint.js';
export { createAttentionReadReceipts } from './read-receipts.js';
export { projectAttention } from './attention.js';
export {
  createOutputService,
  builtinOutputDeclarations,
  type OutputDependencies,
  type OutputFacts,
} from './output-service.js';
