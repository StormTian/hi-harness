import type { JsonValue } from '@hi-harness/contracts';
import { observeGoalEffect, type GoalWorkspace } from '@hi-harness/goals';
import type { ToolService } from '@hi-harness/tools';

/** Tools whose success changes what goal.md shows. */
const changing = new Set([
  'goals_create',
  'goals_edit',
  'goals_publish_progress',
  'tasks_create',
  'tasks_edit',
  'tasks_delete',
]);

/**
 * goals_create and Task tools report the Goal in their output (null for session-owned Tasks);
 * other Goal tools name it in the input.
 */
function goalIdOf(name: string, input: JsonValue, output: JsonValue): string | undefined {
  const source = name === 'goals_create' || name.startsWith('tasks_') ? output : input;
  const id = source && typeof source === 'object' ? (source as Record<string, JsonValue>) : {};
  return typeof id['goalId'] === 'string' ? id['goalId'] : undefined;
}

/** Reads name the Goal's directory so the main chat can open any Goal's goal.md and notes. */
function withDirectory(name: string, output: JsonValue, workspace: GoalWorkspace): JsonValue {
  const record = output && typeof output === 'object' ? (output as Record<string, JsonValue>) : {};
  if (name === 'goals_get' && typeof record['goalId'] === 'string')
    return { ...record, workspace: workspace.directory(record['goalId']) };
  if (name === 'goals_list' && Array.isArray(record['items']))
    return {
      ...record,
      items: record['items'].map((item) => {
        const goal = item as Record<string, JsonValue>;
        return typeof goal['goalId'] === 'string'
          ? { ...goal, workspace: workspace.directory(goal['goalId']) }
          : item;
      }),
    };
  return output;
}

/**
 * Keep each Goal's workspace in step with its data. The refresh runs in the background;
 * a failed refresh never changes the tool result the model sees.
 */
export function withGoalWorkspace(tools: ToolService, workspace: GoalWorkspace): ToolService {
  return {
    list: (context, runId) => tools.list(context, runId),
    async invoke(context, invocation) {
      const result = await tools.invoke(context, invocation);
      if (result.isError) return result;
      if (invocation.name === 'goals_get' || invocation.name === 'goals_list')
        return { ...result, output: withDirectory(invocation.name, result.output, workspace) };
      if (!changing.has(invocation.name)) return result;
      const goalId = goalIdOf(invocation.name, invocation.input, result.output);
      if (goalId) {
        if (invocation.name === 'goals_create')
          await observeGoalEffect(context, goalId, 'workspace', () =>
            workspace.ensure(context.scope, goalId),
          );
        else void workspace.refresh(context.scope, goalId);
      }
      return result;
    },
  };
}
