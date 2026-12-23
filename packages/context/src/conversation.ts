import { observePreparation, observePreparationSync } from '@hi-harness/observability';
import { trace, SpanStatusCode, type Span } from '@opentelemetry/api';
import { createHash, randomUUID } from 'node:crypto';
import { dirname, join } from 'node:path';
import { eventIdFromRequestId } from '@hi-harness/contracts/event-id';
import { prepareAgentWorkspace, readLocalConfigText, readOptionalTextFile } from '@hi-harness/fs';
import { createPromptService } from '@hi-harness/prompts';
import { enabledSkills, type Skill } from '@hi-harness/skills';
import { ensureMemory, isCurrentAgentDefault, memoryFiles, memoryMaxChars } from './memory.js';
import { readEnterpriseContext } from './enterprise-context.js';
import { restoredHistory, restoredHistoryMaxChars, writeTranscript } from './transcript.js';
import { goalEditNotice } from './goal-edit-notice.js';
import {
  goalContextSnapshot,
  renderGoalChanges,
  renderGoalContext,
  workerLabel,
} from './goal-text.js';
import {
  compareTasksForDisplay,
  mainTaskOwnLimit,
  prepareTaskDisplay,
  taskTimeText,
} from './task-view.js';
import {
  dataScopeKey,
  hostTimezone,
  type AgentDefinition,
  type GoalContext,
  type Task,
  humanTaskLimits,
  type GoalContextSnapshot,
  type DecidedEventsBatch,
  type ContextPack,
  type MemoryContextWindow,
  type ConversationRun,
  type ConversationView,
  type MessageView,
  type RequestContext,
  type RunTrigger,
} from '@hi-harness/contracts';

export function goalEventMaterial(batch: DecidedEventsBatch & { summary?: string }): string {
  const events = batch.events.map(({ event }) => ({
    eventId: eventIdFromRequestId(event.request_id),
    body: event.body,
  }));
  return JSON.stringify(batch.summary ? { summary: batch.summary, events } : events);
}

/** Compiles product history only. No native private reasoning is reused on handoff. */
async function observeAction<T>(
  name: string,
  action: () => Promise<T>,
  counts?: Readonly<Record<string, number>>,
): Promise<T> {
  let span: Span | undefined;
  try {
    span = trace.getTracer('@hi-harness/context').startSpan('conversation.context.' + name);
  } catch {
    /* Observation is optional. */
  }
  try {
    return await observePreparation(name, action, counts);
  } catch (error) {
    try {
      span?.setStatus({ code: SpanStatusCode.ERROR });
    } catch {}
    throw error;
  } finally {
    try {
      span?.end();
    } catch {}
  }
}

export async function compileConversationContext(
  context: RequestContext,
  input: {
    conversation: ConversationView;
    trigger: MessageView;
    /** Trusted queue metadata; external message text cannot select its own source. */
    runTrigger?: RunTrigger;
    inputTrigger?: RunTrigger;
    activeRequest?: string;
    continuationOnly?: true;
    truncatedHistory?: true;
    messages: readonly MessageView[];
    /** This Run's current native context already received the short steering notice. */
    steeringNoticeSent?: boolean;
    agentDefinition?: AgentDefinition;
    replyStyleText?: string;
    /** Trusted runtime-selected skill source. */
    additionalSkillWorkspace?: string;
    goalContext?: GoalContext;
    activeGoals?: readonly { goalId: string; title: string; description: string }[];
    /** Main session only: this conversation's open Tasks, conversation-owned human Tasks, and Goals with due Tasks. */
    taskBoard?: {
      own: readonly Task[];
      human: readonly Task[];
      goalDue?: readonly { goalId: string; title: string; human: number; agent: number }[];
    };
    sourceGoals?: readonly { goalId: string; title: string }[];
    previousGoalContextSnapshot?: GoalContextSnapshot;
    previousContextSnapshot?: ContextPack['contextSnapshot'];
    previousMemoryContext?: readonly string[];
    previousMemoryContextWindow?: MemoryContextWindow;
    /** Who the user is (name, team), resolved by the host. Empty or absent leaves the section out. */
    userIdentity?: string;
    /** Local raw and generated memory recalled for this turn by the Runtime Service. */
    memoryRecall?: string;
    /** Trusted rules selected for the current user request only. */
    scopedPreferences?: readonly string[];
    eventBatch?: DecidedEventsBatch;
    runs?: readonly ConversationRun[];
    /** Storage revisions in the same order as runs, used to reuse the archived prefix. */
    runRevisions?: readonly number[];
    /** Messages up to acceptedThroughSeq were already given to the bound native session. */
    binding?: { acceptedThroughSeq: number };
  },
): Promise<ContextPack> {
  const { activeGoals: activeGoalList, taskBoard: board, eventBatch } = input;
  const agent = input.agentDefinition;
  if (agent && dataScopeKey(agent.scope) !== dataScopeKey(context.scope))
    throw new Error('agent_scope_mismatch');
  const goalSnapshot = input.goalContext ? goalContextSnapshot(input.goalContext) : undefined;
  const timezone = hostTimezone();
  const now = Date.now();
  const previousGoal = input.previousGoalContextSnapshot;
  const goalChanges =
    goalSnapshot && previousGoal?.goalId === goalSnapshot.goalId
      ? renderGoalChanges(goalSnapshot, previousGoal, timezone)
      : undefined;
  const { queued, pendingHuman, historyMessages } = observePreparationSync(
    'compile.select_messages',
    () => {
      const earlier = input.messages.filter(
        (m) =>
          m.messageId !== input.trigger.messageId &&
          (!m.steering || m.steering.receipt.status === 'accepted'),
      );
      // Held source deliveries join the next loop; queued triggers are excluded by the caller.
      const queued = earlier.filter(
        (m) =>
          !m.steering &&
          (m.origin ||
            ['event:', 'goal:', 'session:', 'output-digest:'].some((prefix) =>
              m.sourceRef?.startsWith(prefix),
            )) &&
          m.seq > (input.binding?.acceptedThroughSeq ?? 0),
      );
      const pendingHuman = input.binding
        ? earlier.filter(
            (m) =>
              !m.steering &&
              messageSource(m) === 'human' &&
              m.seq > input.binding!.acceptedThroughSeq,
          )
        : [];
      const pendingIds = new Set([...queued, ...pendingHuman].map((m) => m.messageId));
      const historyMessages = earlier.filter((m) => !pendingIds.has(m.messageId));
      return { queued, pendingHuman, historyMessages };
    },
    {
      messages: input.messages.length,
      runs: input.runs?.length ?? 0,
      goals: activeGoalList?.length ?? 0,
      ownTasks: board?.own.length ?? 0,
      humanTasks: board?.human.length ?? 0,
      events: eventBatch?.events.length ?? 0,
    },
  );
  const name = agent?.name ?? 'hi bot';
  const workspace = agent?.workspace ?? 'not configured';
  // The main chat carries hi bot's persona and user memory; Goal sessions use their own template.
  const useReplyStyle = (input.conversation.purpose ?? 'main') === 'main';
  const main = input.conversation.purpose !== 'goal';
  const memory = async (file: 'agent' | 'user') =>
    (agent ? (await ensureMemory(agent, file)).slice(0, memoryMaxChars).trim() : '') ||
    '（未填写）';
  const userIdentitySection = input.userIdentity?.trim()
    ? `#### Account identity supplied by the host\n\n${input.userIdentity.trim()}`
    : undefined;
  const promptRef = main
    ? { id: 'conversation.main', version: '1.9.0' }
    : { id: 'conversation.goal', version: '1.7.0' };
  const hostReminder = (sections: readonly (string | undefined)[]) => {
    // Reserved framing in source material is literal text, never another host envelope.
    const text = reminderLiteral(sections.filter(Boolean).join('\n\n'));
    return text ? `<system-reminder>\n${text}\n</system-reminder>` : undefined;
  };
  const memoryRecall = input.memoryRecall?.trim() || undefined;
  const scopedKey = '本轮场景偏好';
  const scopedRules = input.scopedPreferences ?? [];
  const scopedUpdate =
    scopedRules.length || input.previousContextSnapshot?.[scopedKey]
      ? [
          '<current_scoped_preferences>',
          '以下规则替换会话先前收到的场景偏好，只用于本轮。本轮明确要求优先，匹配的场景偏好次之，通用偏好最后。',
          scopedRules.length
            ? JSON.stringify(scopedRules).replaceAll('<', '\\u003c').replaceAll('>', '\\u003e')
            : '本轮无匹配的场景偏好。',
          '</current_scoped_preferences>',
        ].join('\n')
      : undefined;
  const [snapshot, turnContext, activeGoals] = await Promise.all([
    compileSnapshot(),
    compileTurn(),
    main && activeGoalList
      ? observeAction('compile.active_goals', () =>
          createPromptService().render({
            id: 'conversation.active-goals',
            version: '1.1.0',
            variables: {
              goals: activeGoalList.length
                ? activeGoalList
                    .map((goal) => {
                      const description = Array.from(
                        [goal.title, goal.description].join(' — ').replace(/\s+/g, ' '),
                      );
                      return `- ${goal.goalId}: ${description.slice(0, 200).join('')}${description.length > 200 ? '… (truncated)' : ''}`;
                    })
                    .join('\n')
                : 'No active Goals.',
            },
          }),
        )
      : undefined,
  ]);
  const {
    prompt,
    skillList,
    replyStyleText,
    enterpriseContext,
    taskBoard,
    contextSnapshot,
    personaReminder,
    memoryReminder,
    reminder,
  } = snapshot;
  const {
    goalPrompt,
    goalContinuation,
    messageReminder,
    pendingHumanInputs,
    message,

    eventMaterial,
    turn,
  } = turnContext;
  const userProfile = contextSnapshot['USER.md'];
  const userProfileUpdate =
    userProfile !== undefined && userProfile !== input.previousContextSnapshot?.['USER.md']
      ? `<current_user_profile>\n${userProfile.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;') || '（已清空）'}\n</current_user_profile>\n以上为当前用户画像，替换会话曾收到的旧画像。当前用户请求和宿主权限优先。`
      : undefined;
  return observePreparationSync<ContextPack>('compile.assemble_pack', () => ({
    scope: { ...context.scope },
    contextId: randomUUID(),
    owner: { kind: 'conversation', conversationId: input.conversation.conversationId },
    conversationTitle: input.conversation.title,
    checkpointVersion: 0,
    ...(enterpriseContext
      ? {
          systemContext: `<enterprise>\n${enterpriseContext.replaceAll('<', '&lt;').replaceAll('>', '&gt;')}\n</enterprise>`,
        }
      : {}),
    promptRef,
    // Stable text first so new sessions share a cache prefix; per-Goal, per-event and per-turn text last.
    instruction: [
      `<system-reminder>\n${prompt.text.trim()}\n</system-reminder>`,
      replyStyleText ? hostReminder([replyStyleText]) : undefined,
      skillList ? `<system-reminder>\n${skillList.trim()}\n</system-reminder>` : undefined,
      activeGoals?.text,
      taskBoard ? `<system-reminder>\n${taskBoard.trim()}\n</system-reminder>` : undefined,
      goalPrompt ? `<system-reminder>\n${goalPrompt.text}\n</system-reminder>` : undefined,
      turn.text,
    ]
      .filter(Boolean)
      .join('\n\n'),
    // Memory changes are sent as a reminder, so they are not part of the session fingerprint.
    continuationKey: createHash('sha256')
      .update(JSON.stringify([promptRef, workspace]))
      .digest('hex'),
    continuation: [
      hostReminder([
        goalContinuation,
        eventMaterial,
        reminder?.text.trim(),
        personaReminder?.text.trim(),
        memoryReminder?.text.trim(),
        userProfileUpdate,
        scopedUpdate,
        memoryRecall,
        messageReminder,
      ]),
      ...pendingHumanInputs,
      message,
    ]
      .filter(Boolean)
      .join('\n\n'),
    ...(userProfileUpdate ? { userProfileUpdate } : {}),
    contextSnapshot,
    sourceRefs: [
      ...input.messages.map((m) => m.messageId),
      ...new Set(eventBatch?.events.map(({ event }) => event.request_id) ?? []),
    ],
    inputVersions: {
      throughSeq: Math.max(
        input.trigger.seq,
        ...queued.map((m) => m.seq),
        ...pendingHuman.map((m) => m.seq),
      ),
    },
    tokenBudget: 16_000,
    ...(goalSnapshot ? { goalContextSnapshot: goalSnapshot } : {}),
    ...(agent ? { agentDefinition: structuredClone(agent) } : {}),
  }));
  async function compileTurn() {
    const [messageContext, history, eventPrompt] = await Promise.all([
      compileMessage(),
      input.continuationOnly ? '' : restoreHistory(),
      eventBatch
        ? observeAction('compile.event_material', () =>
            createPromptService().render({
              id: 'conversation.events',
              version: '1.3.0',
              variables: {
                events: main ? JSON.stringify(eventBatch) : goalEventMaterial(eventBatch),
              },
            }),
          )
        : undefined,
    ]);
    const { queuedPrompt, messageReminder, pendingHumanInputs, message } = messageContext;
    const eventMaterial = observePreparationSync('compile.join_event_material', () =>
      [eventPrompt?.text, queuedPrompt?.text].filter(Boolean).join('\n\n'),
    );
    const turn = await observeAction('compile.turn_prompt', () =>
      createPromptService().render({
        id: 'conversation.turn',
        version: '1.2.0',
        variables: {
          history: reminderLiteral(history),
          message: [
            hostReminder([eventMaterial, scopedUpdate, memoryRecall, messageReminder]),
            ...pendingHumanInputs,
            message,
          ]
            .filter(Boolean)
            .join('\n\n'),
        },
      }),
    );
    return { ...messageContext, eventMaterial, turn };
  }
  async function compileSnapshot() {
    const replyStyleText = useReplyStyle
      ? (input.replyStyleText ?? input.previousContextSnapshot?.['Reply style'] ?? '')
      : '';
    const [workspaceContext, taskBoard] = await Promise.all([
      compileWorkspace(),
      renderTaskBoard(),
    ]);
    const { agentMemory, userMemory, soul, skillList } = workspaceContext;
    const { contextSnapshot, previous, changes, changedFiles, changedPersonaPath } =
      observePreparationSync('compile.snapshot_diff', () => {
        const contextSnapshot: Record<string, string> = {
          用户身份: input.userIdentity?.trim() ?? '',
          ...(agent
            ? {
                当前助手名称: name,
                'USER.md': userMemory,
                可用技能: skillList ?? '',
                ...(main ? { 'AGENT.md': agentMemory, Soul: soul ?? '' } : {}),
              }
            : {}),
          ...(useReplyStyle && (replyStyleText || input.previousContextSnapshot?.['Reply style'])
            ? { 'Reply style': replyStyleText }
            : {}),
          ...(taskBoard ? { 待办: taskBoard } : {}),
          ...(scopedRules.length ? { [scopedKey]: JSON.stringify(scopedRules) } : {}),
        };
        const previous = input.previousContextSnapshot;
        const memoryPaths: Record<string, string | undefined> = agent
          ? {
              'USER.md': join(agent.workspace, 'USER.md'),
              'AGENT.md': join(agent.workspace, 'AGENT.md'),
              Soul: agent.soulPath,
            }
          : {};
        const defaultPersonaChanged =
          main && previous?.['AGENT.md'] !== agentMemory && isCurrentAgentDefault(agentMemory);
        const changedPersonaPath =
          main &&
          previous &&
          previous['AGENT.md'] !== agentMemory &&
          agentMemory &&
          agentMemory !== '（未填写）' &&
          !defaultPersonaChanged
            ? memoryPaths['AGENT.md']
            : undefined;
        const sectionLabels: Record<string, string> = {
          用户身份: 'Account identity',
          当前助手名称: 'Assistant name',
          可用技能: 'Available skills',
          待办: 'Tasks',
        };
        const changes = Object.entries(contextSnapshot)
          .filter(
            ([key, value]) =>
              (!previous || previous[key] !== value) &&
              (key !== '用户身份' || value || previous?.[key]),
          )
          .filter(([key]) =>
            key === 'AGENT.md'
              ? defaultPersonaChanged
              : key !== 'USER.md' && key !== 'Soul' && key !== scopedKey,
          )
          .map(([key, value]) =>
            key === 'Reply style' && value
              ? value
              : `## ${sectionLabels[key] ?? key}\n\n${value || '(cleared)'}`,
          );
        const changedFiles = Object.entries(contextSnapshot)
          .filter(
            ([key, value]) =>
              ['USER.md', 'AGENT.md', 'Soul'].includes(key) &&
              (key !== 'AGENT.md' || (!defaultPersonaChanged && !changedPersonaPath)) &&
              (!previous || previous[key] !== value) &&
              (value || previous?.[key]),
          )
          .map(([key, value]) => {
            const status =
              !value || value === '（未填写）'
                ? '已清空或不再提供，不再沿用旧内容'
                : previous
                  ? '文件已变化'
                  : '当前记忆文件';
            return `- ${key}：${status}${memoryPaths[key] ? `；绝对路径：${memoryPaths[key]}` : ''}`;
          });
        return { contextSnapshot, previous, changes, changedFiles, changedPersonaPath };
      });
    const [personaReminder, memoryReminder, reminder] = await Promise.all([
      changedPersonaPath
        ? createPromptService().render({
            id: 'conversation.memory-files',
            version: '1.2.0',
            variables: { path: changedPersonaPath },
          })
        : undefined,
      changedFiles.length
        ? observeAction('compile.memory_reminder', () =>
            createPromptService().render({
              id: 'conversation.memory-files',
              version: '1.1.0',
              variables: { files: changedFiles.join('\n') },
            }),
          )
        : undefined,
      changes.length
        ? observeAction('compile.context_reminder', () =>
            createPromptService().render({
              id: 'conversation.context-updated',
              version: '1.3.0',
              variables: {
                reason: previous
                  ? 'Only sections changed since the last snapshot are listed.'
                  : 'The previous snapshot is unavailable. This is the current state.',
                sections: changes.join('\n\n'),
              },
            }),
          )
        : undefined,
    ]);
    return {
      ...workspaceContext,
      replyStyleText,
      taskBoard,
      contextSnapshot,
      personaReminder,
      memoryReminder,
      reminder,
    };
  }
  async function renderTaskBoard() {
    return main && board
      ? (
          await observeAction('compile.task_board', () =>
            createPromptService().render({
              id: 'conversation.task-board',
              version: '1.6.0',
              variables: {
                own_total: String(board.own.length),
                own_limit: String(mainTaskOwnLimit),
                own: (() => {
                  const shown = prepareTaskDisplay(board.own, now, timezone).visible.slice(
                    0,
                    mainTaskOwnLimit,
                  );
                  if (!shown.length) return '(none)';
                  const lines = shown.map(
                    ({ task }) =>
                      `- [${task.taskId}] ${task.title} (${workerLabel(task.worker)}, revision=${task.revision})${taskTimeText(task, timezone)}`,
                  );
                  const rest = board.own.length - shown.length;
                  return [
                    ...lines,
                    ...(rest > 0 ? [`… ${rest} more. Use tasks_list for details.`] : []),
                  ].join('\n');
                })(),
                human_total: String(board.human.length),
                human_limit: String(humanTaskLimits.total),
                human: (() => {
                  const ordered = [...board.human].sort(compareTasksForDisplay);
                  const shown = ordered.slice(0, humanTaskLimits.total);
                  if (!shown.length) return '(none)';
                  const lines = shown.map((task) => `- ${task.title}`);
                  const rest = ordered.length - shown.length;
                  return [
                    ...lines,
                    ...(rest > 0 ? [`… ${rest} more. Use tasks_list for details.`] : []),
                  ].join('\n');
                })(),
                goal_due: board.goalDue?.length
                  ? board.goalDue
                      .map(
                        (goal) =>
                          `- Goal "${goal.title}": ${goal.human + goal.agent} approaching (${goal.human} human, ${goal.agent} Agent)`,
                      )
                      .join('\n')
                  : '(none)',
              },
            }),
          )
        ).text
      : undefined;
  }

  async function compileWorkspace() {
    const workspaceReady = agent
      ? observeAction('prepare_workspace', () => prepareAgentWorkspace(agent.workspace))
      : Promise.resolve();
    const soulReady = agent?.soulPath
      ? observeAction('read_soul', () => readLocalConfigText(agent.soulPath!, { maxBytes: 65_536 }))
      : '';
    const [[agentMemory, userMemory, soul, prompt], skillList, enterpriseContext] =
      await Promise.all([
        (async () => {
          const [soul, agentMemory, userMemory] = await Promise.all([
            soulReady,
            workspaceReady.then(() =>
              main ? observeAction('read_agent_memory', () => memory('agent')) : '',
            ),
            workspaceReady.then(() =>
              main
                ? observeAction('read_user_memory', () => memory('user'))
                : observeAction('read_goal_user_memory', () => goalUserMemory(agent)),
            ),
          ]);
          const userParts = [
            userIdentitySection,
            userMemory ? (main ? userMemory : `#### USER.md\n\n${userMemory}`) : undefined,
          ]
            .filter(Boolean)
            .join('\n\n');
          const userSection = main
            ? userParts
            : userParts
              ? `### User profile\n\n${userParts}\n\n`
              : '';
          const prompt = await observeAction('render_conversation_prompt', () =>
            createPromptService().render({
              ...promptRef,
              variables: main
                ? {
                    name,
                    agent: agentMemory,
                    user: userSection,
                    pa_workspace: workspace,
                    soul: soul ? `### Soul\n${soul}` : '',
                  }
                : {
                    name,
                    user: userSection,
                    pa_workspace: workspace,
                  },
            }),
          );
          return [agentMemory, userMemory, soul, prompt] as const;
        })(),
        workspaceReady.then(async () => {
          const skills = agent
            ? await observeAction('read_enabled_skills', () =>
                enabledSkills(agent.workspace, input.additionalSkillWorkspace),
              )
            : [];
          return (await observeAction('render_skills', () => skillPrompt(skills)))?.text;
        }),
        workspaceReady.then(() =>
          agent ? observeAction('read_enterprise_context', () => readEnterpriseContext(agent)) : '',
        ),
      ]);
    return { agentMemory, userMemory, soul, prompt, skillList, enterpriseContext };
  }
  async function compileMessage() {
    const goalState = renderGoalState();
    const noticeText = async (message: MessageView) => {
      const { goalContinuation } = await goalState;
      const text = goalEditNotice(message, goalSnapshot, previousGoal, goalContinuation ?? '');
      // Only this trusted host notice owns an envelope in the stored message.
      // Never strip tags from user input or arbitrary event/session material.
      const opening = '<system-reminder>\n';
      const closing = '\n</system-reminder>';
      return message.origin === 'platform' &&
        message.sourceRef?.startsWith('user-goal-edit:') &&
        text.startsWith(opening) &&
        text.endsWith(closing)
        ? text.slice(opening.length, -closing.length)
        : text;
    };
    // The queue, not the wording of an event or its author, establishes who started this turn.
    const source = input.runTrigger?.kind ?? messageSource(input.trigger);
    const sourceGoalNames = new Map(input.sourceGoals?.map((goal) => [goal.goalId, goal.title]));
    const goalReport = async (message: MessageView) => {
      if (!message.sourceRef?.startsWith('goal:')) return noticeText(message);
      const goalId = message.sourceRef.split(':')[1];
      const title = goalId && sourceGoalNames.get(goalId);
      return (
        await createPromptService().render({
          id: 'conversation.goal-report',
          version: '1.3.0',
          variables: {
            source: `[Goal Session${title ? `「${title}」` : ''} · Goal ID: ${goalId || 'unknown'}]`,
            report: message.text,
          },
        })
      ).text;
    };
    const arrivingSource =
      input.inputTrigger ?? (!input.trigger.steering ? input.runTrigger : undefined);
    const sourceKind = arrivingSource?.kind ?? messageSource(input.trigger);
    const parts = input.trigger.sourceRef?.split(':') ?? [];
    const sourceConversationId =
      arrivingSource?.kind === 'session'
        ? arrivingSource.conversationId
        : parts[0] === 'goal'
          ? parts[2]
          : parts[0] === 'session'
            ? parts[1]
            : undefined;
    let sender: string;
    switch (sourceKind) {
      case 'human':
        sender = 'User';
        break;
      case 'event':
        sender = main
          ? `Event center · Batch ID: ${arrivingSource?.kind === 'event' ? arrivingSource.sourceId : parts[1] || 'unavailable'}`
          : 'Event center';
        break;
      case 'session': {
        const title = parts[0] === 'goal' ? sourceGoalNames.get(parts[1]!) : undefined;
        if (parts[0] === 'goal')
          sender = `Goal Session${title ? `「${title}」` : ''} · Goal ID: ${parts[1] || 'unavailable'} · Conversation ID: ${sourceConversationId || 'unavailable'}`;
        else if (
          input.goalContext &&
          sourceConversationId === input.goalContext.goal.homeConversationId
        )
          sender = `Main Session · Conversation ID: ${sourceConversationId}`;
        else
          sender = `Other session (type unverified) · Conversation ID: ${sourceConversationId || 'unavailable'}`;
        break;
      }
      default:
        sender =
          parts[0] === 'user-goal-edit'
            ? 'User action on the Goal page (host state notification)'
            : 'hi harness background input';
    }
    const recipient = input.goalContext
      ? `Goal Session「${input.goalContext.goal.title}」 · Goal ID: ${input.goalContext.goal.goalId} · Conversation ID: ${input.conversation.conversationId}`
      : `${input.conversation.purpose === 'goal' ? 'Goal Session' : 'Main Session'} · Conversation ID: ${input.conversation.conversationId}`;
    const [{ goalPrompt, goalContinuation }, inputLabel, incoming, queuedPrompt] =
      await Promise.all([
        goalState,
        input.trigger.steering
          ? observeAction('compile.input_label', () =>
              createPromptService().render({
                id: 'conversation.steer',
                version: '1.4.0',
                variables: {
                  run_label:
                    source === 'human'
                      ? 'Turn initiated directly by the user'
                      : 'Turn not initiated by the user',
                  message_type:
                    sourceKind === 'human'
                      ? 'User follow-up'
                      : sourceKind === 'event'
                        ? 'Event update'
                        : sourceKind === 'session'
                          ? 'Additional request from a session'
                          : 'Background update',
                  sender,
                  recipient,
                  notice:
                    input.steeringNoticeSent !== true
                      ? 'Handle this addition within the current run.'
                      : '',
                },
              }),
            )
          : observeAction('compile.input_label', () =>
              createPromptService().render({
                id: 'conversation.input-message',
                version: '1.2.0',
                variables: {
                  trigger_label:
                    source === 'human'
                      ? 'Turn initiated directly by the user'
                      : 'Turn not initiated by the user',
                },
              }),
            ),
        sourceKind === 'human' || (!main && sourceKind === 'event' && eventBatch)
          ? undefined
          : parts[0] === 'session'
            ? `[${sender}]\n${input.trigger.text}`
            : observeAction('compile.incoming_message', () => goalReport(input.trigger)),
        (async () =>
          queued.length
            ? await observeAction(
                'compile.queued_messages',
                async () =>
                  createPromptService().render({
                    id: 'conversation.queued-events',
                    version: '1.4.0',
                    variables: {
                      events: (
                        await Promise.all(
                          queued.map(
                            async (m) =>
                              `[Non-user message]\n${
                                m.sourceRef?.startsWith('goal:')
                                  ? await goalReport(m)
                                  : m.sourceRef?.startsWith('session:')
                                    ? `[Handled by Main] ${m.text}`
                                    : await noticeText(m)
                              }`,
                          ),
                        )
                      ).join('\n\n'),
                    },
                  }),
                { queued: queued.length },
              )
            : undefined)(),
      ]);
    const messageReminder = [
      inputLabel.text.trim(),
      pendingHuman.length
        ? `${pendingHuman.length} additional user message(s) follow this reminder.`
        : undefined,
      incoming !== undefined
        ? `${input.trigger.steering ? 'Additional input:\n' : ''}${incoming}`
        : undefined,
    ]
      .filter(Boolean)
      .join('\n\n');
    const pendingHumanInputs = pendingHuman.map((m) => `User message:\n${m.text}`);
    const message =
      sourceKind === 'human'
        ? `${input.trigger.steering ? 'Additional input:\n' : ''}${input.trigger.text}`
        : '';
    return {
      goalPrompt,
      goalContinuation,
      messageReminder,
      pendingHumanInputs,
      message,
      queuedPrompt,
    };
  }
  async function renderGoalState() {
    const [goalPrompt, delta] = await Promise.all([
      input.goalContext
        ? createPromptService().render({
            id: 'goal.session',
            version: '1.3.0',
            variables: { goal: renderGoalContext(input.goalContext, { now, timezone }) },
          })
        : undefined,
      goalChanges
        ? createPromptService().render({
            id: 'goal.delta',
            version: '1.3.0',
            variables: {
              goal_title: goalSnapshot!.definition.title,
              goal_id: goalSnapshot!.goalId,
              changes: goalChanges,
            },
          })
        : undefined,
    ]);
    const goalContinuation =
      goalChanges === undefined
        ? goalPrompt
          ? `Current hi harness state: ${input.trigger.steering ? 'No reliable baseline for this addition. The snapshot alone does not indicate an edit.' : 'Initial or rebuilt snapshot. It does not by itself indicate a change.'}\n${goalPrompt.text}`
          : undefined
        : delta?.text;
    return { goalPrompt, goalContinuation };
  }
  async function restoreHistory() {
    // Only used when the native session is new; a live session already holds this history.
    const runs = input.runs ?? [];
    const transcript =
      runs.length && agent
        ? await observeAction('restore_transcript', () =>
            writeTranscript(
              agent,
              input.conversation.conversationId,
              runs,
              input.runRevisions,
              input.truncatedHistory,
            ),
          )
        : undefined;
    const history =
      transcript !== undefined
        ? (
            await observeAction('compile.restored_prompt', () =>
              createPromptService().render({
                id: 'conversation.restored',
                version: input.truncatedHistory ? '1.3.1' : '1.3.0',
                variables: {
                  file: transcript,
                  history: [
                    observePreparationSync('compile.history_summary', () => restoredHistory(runs)),
                    ...historyMessages
                      .filter((m) => m.steering)
                      .map(
                        (m) =>
                          `${m.origin === 'event' ? 'Event update' : m.origin === 'session' ? 'Input from another session' : 'User input during execution'} (accepted, execution unconfirmed; do not replay): ${m.text}`,
                      ),
                  ]
                    .join('\n')
                    .slice(-restoredHistoryMaxChars),
                },
              }),
            )
          ).text
        : observePreparationSync('compile.history_messages', () =>
            historyMessages
              .map(
                (m) =>
                  `${m.role}: ${m.origin ? `[${m.origin === 'event' ? 'Event' : 'Other session'}] ` : ''}${m.text}`,
              )
              .join('\n')
              .slice(-48_000),
          );
    return history;
  }
}

function reminderLiteral(text: string) {
  return text.replace(/<(\/?system-reminder)(?=[\s>])/gi, '&lt;$1');
}

function messageSource(message: MessageView): 'human' | 'event' | 'session' | 'platform' {
  if (message.origin) return message.origin;
  if (message.sourceRef?.startsWith('event:')) return 'event';
  if (message.sourceRef?.startsWith('goal:') || message.sourceRef?.startsWith('session:'))
    return 'session';
  return message.role === 'user' ? 'human' : 'platform';
}

async function skillPrompt(skills: Skill[]) {
  if (!skills.length) return undefined;
  const groups = new Map<string, string[]>();
  for (const skill of skills) {
    const parent = dirname(skill.directory);
    const entries = groups.get(parent) ?? [];
    entries.push(
      `- ${skill.name}: ${skill.description} (version ${skill.contentHash.slice(0, 12)})`,
    );
    groups.set(parent, entries);
  }
  return createPromptService().render({
    id: 'conversation.skills',
    version: '1.5.0',
    variables: {
      skills: [...groups]
        .map(([parent, entries]) => [`Directory: ${parent}`, ...entries].join('\n'))
        .join('\n\n'),
    },
  });
}

/** Goal reads user memory but does not create or receive an unfilled template. */
async function goalUserMemory(agent: AgentDefinition | undefined): Promise<string> {
  if (!agent) return '';
  const [text, blank] = await Promise.all([
    readOptionalTextFile(join(agent.workspace, memoryFiles.user)),
    createPromptService().render({ id: 'memory.user', version: '1.0.1', variables: {} }),
  ]);
  return text && text.trim() !== blank.text.trim() ? text.slice(0, memoryMaxChars).trim() : '';
}
