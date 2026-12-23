import type { RequestContext, JsonValue } from './common.js';
import type { ToolDefinition } from './domain.js';

import type { RunTrigger } from './chat.js';
import type { TaskOwner } from './task.js';
/** Current product Run resolved by RuntimeHost, never supplied by model tool arguments. */
export interface ToolOrigin {
  /** Frozen by the host for this Run. Null keeps native policy, absence means unknown. */
  permission?: import('./model.js').RuntimePermission | null;
  /** Host-selected skill source frozen with the managed Run; never model input. */
  additionalSkillWorkspace?: string;
  /** Bound by the host when dispatching a Goal session. */
  goalSession?: true;
  conversationId: string;
  runId: string;
  /** Trusted local artifact directory. */
  artifactRoot?: string;
  /** Host-selected agent workspace containing desktop-imported .hh-attachments. */
  attachmentWorkspace?: string;
  /** Original trigger supplied by the managed Run; absence does not imply human initiation. */
  trigger?: RunTrigger;
  /** Frozen by Conversations; a model/tool argument cannot grant reply permission. */
  replyToRunId?: string;
  /** Set by the conversation queue for isolated scheduled work. */
  freshBackground?: true;
  runtimeKind?: import('./runtime.js').RuntimeKind;
  backgroundTask?: import('./domain.js').ContextPack['backgroundTask'];
}

export interface ToolInvocation {
  name: string;
  callId: string;
  input: JsonValue;
  runId: string;
  /** Resolved by the host, never accepted from model arguments. */
  origin?: ToolOrigin;
  /** Task 归属由可信宿主解析。 */
  taskOwner?: TaskOwner;
  /** Set by authenticated desktop task actions only, never from model input. */
  userTaskAction?: true;
}
export interface ToolResult {
  callId: string;
  isError: boolean;
  output: JsonValue;
}
export interface ToolService {
  list(
    context: RequestContext,
    runId: string,
    catalog?: 'registered',
  ): Promise<readonly ToolDefinition[]>;
  invoke(context: RequestContext, invocation: ToolInvocation): Promise<ToolResult>;
}

/** Direct delivery and user interaction belong to the owning conversation. */
export function allowsFreshBackgroundTool(name: string): boolean {
  return ![
    'request_output',
    'goals_notify',
    'goals_advance',
    'goals_publish_progress',
    'ask_user_input',
    'memory_modify',
    'voice_call_watch_approval',
    'voice_call_schedule_urgent',
    'voice_call_cancel',
  ].includes(name);
}

/** User-facing interaction is bound to the original trigger, even after a steer. */
export function goalContactDenial(isGoal: boolean, trigger: RunTrigger | undefined) {
  if (isGoal && trigger?.kind !== 'human')
    return 'The user may not be present in this Goal conversation. If you need a human response, use goals_notify to ask through the main conversation. Include any choices or required fields. If goals_notify is unavailable in an isolated run, leave the question in the internal handoff.';
}
