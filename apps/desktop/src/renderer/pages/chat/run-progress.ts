import type { ChatSnapshot, RuntimeEvent } from '@hi-harness/contracts';
import type { MessageKey } from '../../i18n/locale-messages.js';
import { t } from '../../i18n/locale.js';
import { skillName } from '../diagnostics/tool-diagnostics.js';

const toolLabels = new Map<string, MessageKey>([
  ['request_output', 'desktop.timeline.reply'],
  ['goals_create', 'desktop.chat.createGoal'],
  ['goals_prepare_followup', 'desktop.chat.planFollowup'],
  ['goals_confirm_followup', 'desktop.chat.startFollowup'],
  ['goals_publish_update', 'desktop.chat.publishActivity'],
  ['goals_list', 'desktop.chat.viewGoals'],
  ['goals_get', 'desktop.chat.viewGoalDetails'],
  ['goals_edit', 'desktop.chat.updateGoal'],
  ['goals_advance', 'desktop.chat.scheduleGoal'],
  ['goals_notify', 'desktop.chat.notifyGoal'],
  ['goals_append_progress', 'desktop.chat.recordProgress'],
  ['goals_publish_progress', 'desktop.chat.publishReport'],
  ['goals_list_progress', 'desktop.chat.viewProgress'],
  ['tasks_create', 'desktop.chat.addTodo'],
  ['tasks_list', 'desktop.chat.viewTodos'],
  ['tasks_get', 'desktop.chat.todoDetail'],
  ['tasks_edit', 'desktop.chat.updateTodo'],
  ['tasks_delete', 'desktop.chat.deleteTodo'],
  ['events_search', 'desktop.chat.findMessage'],
  ['skill', 'desktop.chat.readSkill'],
  ['read', 'desktop.chat.readFile'],
  ['write', 'desktop.chat.saveFile'],
  ['edit', 'desktop.chat.editFiles'],
  ['fileChange', 'desktop.chat.editFiles'],
  ['apply_patch', 'desktop.chat.editFiles'],
  ['bash', 'desktop.chat.runCommand'],
  ['exec', 'desktop.chat.runCommand'],
  ['exec_command', 'desktop.chat.runCommand'],
  ['commandExecution', 'desktop.chat.runCommand'],
  ['webSearch', 'desktop.chat.searchWeb'],
  ['web_search', 'desktop.chat.searchMaterials'],
  ['web_fetch', 'desktop.chat.readWebPage'],
]);

export function runToolLabel(name: string, input?: string) {
  const skill = skillName(name, input);
  if (skill) return t('desktop.chat.readNamedSkill', { skill });
  const key = toolLabels.get(name);
  return key ? t(key) : t('desktop.chat.runNamedAction', { action: name });
}

type ToolStart = Extract<RuntimeEvent, { type: 'tool_started' }>;
type ToolResult = Extract<RuntimeEvent, { type: 'tool_completed' }> & { input?: string };
type Activity =
  | ToolResult
  | Extract<RuntimeEvent, { type: 'tool_started' | 'text' | 'context_compacted' | 'retrying' }>;

// Snapshots contain a bounded event window that can include several runs.
export function currentRunProgress(
  events: ChatSnapshot['events'] | undefined,
  runId: string | undefined,
  replyVisible = false,
) {
  const pending = new Map<string, ToolStart>();
  let lastStep: Activity | undefined;
  let retry: Extract<Activity, { type: 'retrying' }> | undefined;
  let sequence: number | undefined;
  let ended = false;
  for (const row of events ?? []) {
    if (row.runId !== runId) continue;
    const event = row.event;
    sequence = event.sequence;
    switch (event.type) {
      case 'terminal':
        ended = true;
        break;
      case 'started':
        ended = false;
        break;
      case 'tool_started':
        if (
          !replyVisible ||
          (event.name !== 'request_output' && event.name !== 'get_output_result')
        )
          pending.set(event.callId, event);
        break;
      case 'tool_completed': {
        const input = pending.get(event.callId)?.input;
        pending.delete(event.callId);
        if (event.name === 'request_output' && !event.failed) {
          lastStep = undefined;
          break;
        }
        lastStep = input === undefined ? event : { ...event, input };
        break;
      }
      case 'text':
        if (event.text.trim()) lastStep = event;
        break;
      case 'context_compacted':
        lastStep = event;
        break;
      case 'retrying':
        retry = event.active ? event : undefined;
        break;
    }
  }
  // Delivery receipts describe one message. A turn may deliver several before it ends.
  return {
    sequence,
    ended,
    activity: retry ?? [...pending.values()].at(-1) ?? (replyVisible ? undefined : lastStep),
  };
}

export function progressLabel(
  activity: Exclude<Activity, { type: 'retrying' }> | undefined,
  { replyVisible = false, slow = false } = {},
) {
  if (!activity) {
    if (slow) return t('desktop.chat.noNewProgress');
    return t(replyVisible ? 'desktop.chat.runStillActive' : 'desktop.chat.processing');
  }
  const label = activityLabel(activity);
  return slow ? t('desktop.chat.lastActivity', { activity: label }) : label;
}

function activityLabel(activity: Exclude<Activity, { type: 'retrying' }>) {
  switch (activity.type) {
    case 'tool_started':
      return t('desktop.chat.activeAction', {
        action: runToolLabel(activity.name, activity.input),
      });
    case 'tool_completed':
      return t(activity.failed ? 'desktop.chat.failedAction' : 'desktop.chat.finishedAction', {
        action: runToolLabel(activity.name, activity.input),
      });
    case 'text':
      return t('desktop.chat.writingResponse');
    case 'context_compacted':
      return t('desktop.chat.compactedContext');
  }
}
