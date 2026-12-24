export { createGoalTaskService, type GoalTaskService } from './operations.js';
export type * from './api.js';
export type * from './ports.js';
export { listActiveGoals, type ActiveGoal } from './active-goals.js';
export { advanceGoal } from './advance.js';
export {
  createGoalWorkspace,
  goalWorkspaceDirectory,
  renderGoalMarkdown,
  type GoalWorkspace,
  type GoalWorkspaceOptions,
} from './workspace.js';
export { createTaskConfirmationService } from './task-confirmation.js';

export {
  creationEffects,
  changeWarnings,
  observeGoalEffect,
  type GoalMutationHooks,
} from './mutation-effects.js';

export { notifyGoalEdit, notifyConversationTaskState } from './edit-notifications.js';
export {
  createGoalFollowups,
  type FollowupPorts,
  activeGoalFollowups,
  ownedGoalFollowup,
} from './followups.js';
export { createIdeaGuidance, type LegacyFollowupSource } from './idea-guidance.js';
