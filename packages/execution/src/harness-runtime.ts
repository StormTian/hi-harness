import { redactDiagnostics } from '@hi-harness/diagnostics';
import { ApplicationError, RuntimeRecoveringError } from '@hi-harness/contracts';
import { rememberCodexModelFork } from './model-fork.js';
import { preparePromptInput } from './prompt-input.js';
import {
  ModelSwitchBusyError,
  RunNotActiveError,
  type RunHandle,
  type RunResult,
} from '@hi-harness/harness-adapter';
import {
  dataScopeKey,
  runtimeSessionConfigurationKey,
  goalContactDenial,
  computerUseApprovalDetails,
  type ContextPack,
  type RuntimeAdapter,
  type RuntimeCapabilities,
  type RuntimeEvent,
  type RuntimeRunHandle,
  type RuntimeSession,
  type RuntimeApproval,
  type ToolOrigin,
} from '@hi-harness/contracts';
import {
  runtimeCapabilities,
  type RuntimeBindingInput,
  type RuntimeBinding,
} from '@hi-harness/runtime';

function modelUpdateError(error: unknown) {
  return error instanceof ModelSwitchBusyError
    ? new ApplicationError('model_switch_busy', error.message)
    : error;
}

const state = (status: string) =>
  status === 'completed'
    ? ('succeeded' as const)
    : status === 'unknown'
      ? ('unknown_outcome' as const)
      : status === 'cancelled'
        ? ('cancelled' as const)
        : ('failed' as const);

/** hi harness ownership, policy and event mapping over the independent Adapter. */
export async function createHarnessRuntime(
  bindingInput: RuntimeBindingInput,
): Promise<RuntimeBinding> {
  const {
    harness: sdk,
    context: trusted,
    profile,
    nativeSession,
    extension,
    product: options,
    bindRun,
  } = bindingInput;
  const declared = await sdk.describeCapabilities();
  const sessions = new Map<
    string,
    {
      session: RuntimeSession;
      owner: string;
      namespace: 'direct' | 'side' | 'goal';
      configuration: string;
      customModel: boolean;
      configurationWithoutModel: string;
      configurationWithoutSystemPrompt: string;
    }
  >();
  // A session is not registered until its async preparation and native creation finish.
  let pendingSessions = 0;
  const toolOrigins = new Map<string, ToolOrigin>();
  const runs = new Map<
    string,
    {
      handle: RunHandle;
      receipt: RuntimeRunHandle;
      reconciled?: RunResult;
      approvals: Map<string, { request: RuntimeApproval; deciding: boolean }>;
    }
  >();
  const expiredRuns = new Map<
    string,
    {
      receipt: RuntimeRunHandle;
      state: 'cancelled' | 'failed';
      failureReason: import('@hi-harness/contracts').RuntimeFailureReason;
    }
  >();
  const stopSubagents = sdk.subscribeSubagents((activity) => {
    const parent = [...sessions.values()].find(
      (s) => s.session.nativeSessionId === activity.parentThreadId,
    );
    if (!parent) return;
    const owner = JSON.parse(parent.owner) as ContextPack['owner'];
    if (owner.kind !== 'conversation') return;
    const origin = toolOrigins.get(parent.session.runtimeSessionId);
    void options
      .onSubagentActivity?.(trusted, {
        ...activity,
        profileId: profile.profileId,
        conversationId: owner.conversationId,
        ...(origin && (activity.kind === 'started' || activity.kind === 'interacted')
          ? { parentRunId: origin.runId, userRequested: origin.trigger?.kind === 'human' }
          : {}),
      })
      .catch((error) => options.onSubagentError?.(error));
  });
  const native = (handle: RuntimeRunHandle) => {
    const run = runs.get(handle.runId);
    if (
      !run ||
      run.receipt.attemptId !== handle.attemptId ||
      run.receipt.nativeSessionId !== handle.nativeSessionId ||
      run.receipt.nativeRunId !== handle.nativeRunId
    )
      throw new Error('runtime_run_not_owned');
    return run.handle;
  };
  const capabilities = async (): Promise<RuntimeCapabilities> => {
    const info = await sdk.describe();
    if (info.availability !== 'ready') {
      const reason = info.unavailableReason ?? '执行器暂不可用';
      if (info.recovering) throw new RuntimeRecoveringError(reason);
      throw new ApplicationError('unavailable', reason);
    }
    const actions = await sdk.describeActions();
    return runtimeCapabilities(profile.kind, info, actions);
  };
  const adapter: RuntimeAdapter = {
    capabilities,
    async createSession(input) {
      pendingSessions++;
      try {
        validateContext(input.context);
        const allowed = new Set(extension.tools!.map((tool) => tool.name));
        if (input.tools.some((tool) => !allowed.has(tool.name)))
          throw new Error('runtime_tool_not_configured');
        const configuration = input.context.runtime;
        const requested =
          configuration?.toolNames ??
          (input.tools.length ? input.tools.map((t) => t.name) : undefined);
        if (requested?.some((name) => !allowed.has(name)))
          throw new Error('Session tool not mounted');
        if (input.purpose === 'sidechat' && !nativeSession && requested?.length)
          throw new Error('managed_sidechat_tools_unsupported');
        const activeNames =
          input.purpose === 'sidechat' && !nativeSession
            ? []
            : await bindingInput.activeToolNames(input);
        let toolNames = activeNames.filter(
          (name) =>
            allowed.has(name) &&
            (!requested || requested.includes(name)) &&
            (input.purpose !== 'sidechat' ||
              input.sidechatOrigin === 'hh' ||
              name !== 'manage_config_variable'),
        );
        if (
          nativeSession &&
          input.nativeSessionId &&
          requested === undefined &&
          declared.capabilities['session.resume'].semantics?.tools === 'inherited'
        ) {
          const source = await sdk.describeActions({
            nativeSessionId: input.nativeSessionId,
            options: { toolNames },
          });
          // Default bindings follow the source's real native catalog. Explicit selections
          // remain unchanged and must satisfy the Adapter's inheritance contract.
          if (source.inheritedTools !== undefined) {
            const inherited = new Set(source.inheritedTools.map((tool) => tool.name));
            // A hi harness side chat resumes with its original declarations. The host
            // still checks current availability when a native tool call is dispatched.
            const mounted =
              input.purpose === 'sidechat' && input.sidechatOrigin === 'hh'
                ? [...allowed]
                : toolNames;
            toolNames = mounted.filter((name) => inherited.has(name));
          }
        }
        const sessionOptions = {
          ...configuration,
          ...(declared.configuration.some((config) => config.name === 'env')
            ? {
                env: {
                  HH_AGENT_ID: trusted.scope.agentId,
                  HH_SESSION_ID: input.sessionBindingId,
                  HH_SESSION_KEY:
                    input.context.owner.kind === 'conversation'
                      ? input.context.owner.conversationId
                      : input.context.owner.kind === 'goal'
                        ? input.context.owner.goalSessionId
                        : input.context.owner.occurrenceId,
                  HH_CHANNEL: 'hh',
                },
              }
            : {}),
          ...(input.purpose === 'sidechat'
            ? { purpose: 'sidechat' as const }
            : input.purpose === 'goal_run'
              ? { purpose: 'goal' as const }
              : {}),
          ...(configuration?.model
            ? {
                model: {
                  id: configuration.model.id,
                  ...(configuration.model.reasoningEffort
                    ? { reasoningEffort: configuration.model.reasoningEffort }
                    : {}),
                  ...(configuration.model.provider
                    ? { provider: configuration.model.provider }
                    : {}),
                },
              }
            : {}),
          toolNames,
        };
        const plan =
          input.nativeSessionId && input.purpose === 'sidechat' && profile.kind === 'codex'
            ? await sdk.planContinuation(input.nativeSessionId, {
                ...(input.nativeHistoryRootId
                  ? { sourceNativeSessionId: input.nativeHistoryRootId }
                  : {}),
                ...(sessionOptions.model ? { model: sessionOptions.model } : {}),
              })
            : undefined;
        const continuation = {
          ...sessionOptions,
          ...(input.nativeSessionVersion !== undefined
            ? { expectedNativeSessionVersion: input.nativeSessionVersion }
            : {}),
        };
        const receipt =
          plan?.action === 'fork'
            ? await sdk.forkConversation(input.nativeSessionId!, {
                ...continuation,
                ...(plan.model ? { model: plan.model } : {}),
              })
            : input.nativeSessionId
              ? await sdk.continueConversation(input.nativeSessionId, continuation)
              : await sdk.createConversation(sessionOptions);
        try {
          if (
            input.nativeSessionId &&
            configuration?.systemPrompt !== undefined &&
            declared.capabilities['session.updateInstructions'].status === 'supported'
          )
            await sdk.setSessionSystemPrompt(receipt.id, configuration.systemPrompt);
          if (
            options.storage &&
            input.nativeHistoryRootId &&
            input.nativeSessionId !== receipt.nativeId
          )
            await rememberCodexModelFork(
              options.storage,
              trusted,
              input.nativeHistoryRootId,
              receipt.nativeId,
            );
        } catch (error) {
          try {
            await sdk.closeSession(receipt.id);
          } catch (cleanupError) {
            throw new AggregateError([error, cleanupError], 'Failed to prepare and close session', {
              cause: error,
            });
          }
          throw error;
        }
        const session: RuntimeSession = {
          runtimeSessionId: receipt.id,
          nativeSessionId: receipt.nativeId,
          ...(sdk.sessionVersion(receipt.nativeId)
            ? { nativeSessionVersion: sdk.sessionVersion(receipt.nativeId)! }
            : {}),
          kind: profile.kind,
          state: 'ready',
        };
        sessions.set(session.runtimeSessionId, {
          session,
          owner: JSON.stringify(input.context.owner),
          namespace:
            input.purpose === 'sidechat'
              ? 'side'
              : input.purpose === 'goal_run'
                ? 'goal'
                : 'direct',
          configuration: runtimeSessionConfigurationKey(configuration),
          customModel: Boolean(
            configuration?.model?.configurationId || configuration?.model?.accountProviderId,
          ),
          configurationWithoutModel: runtimeSessionConfigurationKey(configuration, false),
          configurationWithoutSystemPrompt: runtimeSessionConfigurationKey(
            configuration,
            true,
            false,
          ),
        });
        bindingInput.bindSession(session.runtimeSessionId, true);
        return { ...session };
      } finally {
        pendingSessions--;
      }
    },
    ...(declared.capabilities['session.updateModel'].status === 'supported'
      ? {
          ...(sdk.canSetSessionModel && {
            canUpdateSessionModel(
              session: RuntimeSession,
              model?: import('@hi-harness/contracts').RuntimeModelSelection,
            ) {
              const binding = sessions.get(session.runtimeSessionId);
              if (!binding || binding.session.nativeSessionId !== session.nativeSessionId)
                throw new Error('runtime_session_not_owned');
              try {
                // A busy session must reject the switch even if the target needs another connection.
                return (
                  sdk.canSetSessionModel!(session.runtimeSessionId, model) &&
                  !binding.customModel &&
                  !model?.configurationId &&
                  !model?.accountProviderId
                );
              } catch (error) {
                throw modelUpdateError(error);
              }
            },
          }),
          async updateSessionModel(session: RuntimeSession, context: ContextPack) {
            validateContext(context);
            const binding = sessions.get(session.runtimeSessionId);
            if (
              !binding ||
              binding.owner !== JSON.stringify(context.owner) ||
              binding.session.nativeSessionId !== session.nativeSessionId
            )
              throw new Error('runtime_session_not_owned');
            if (
              binding.configurationWithoutModel !==
              runtimeSessionConfigurationKey(context.runtime, false)
            )
              throw new Error('runtime_session_configuration_changed');
            try {
              await sdk.setSessionModel(session.runtimeSessionId, context.runtime?.model);
            } catch (error) {
              throw modelUpdateError(error);
            }
            binding.configuration = runtimeSessionConfigurationKey(context.runtime);
            binding.configurationWithoutSystemPrompt = runtimeSessionConfigurationKey(
              context.runtime,
              true,
              false,
            );
          },
        }
      : {}),
    ...(declared.capabilities['session.updateInstructions'].status === 'supported'
      ? {
          async updateSessionSystemPrompt(session: RuntimeSession, context: ContextPack) {
            validateContext(context);
            const binding = sessions.get(session.runtimeSessionId);
            if (
              !binding ||
              binding.owner !== JSON.stringify(context.owner) ||
              binding.session.nativeSessionId !== session.nativeSessionId
            )
              throw new Error('runtime_session_not_owned');
            if (
              binding.configurationWithoutSystemPrompt !==
              runtimeSessionConfigurationKey(context.runtime, true, false)
            )
              throw new Error('runtime_session_configuration_changed');
            await sdk.setSessionSystemPrompt(
              session.runtimeSessionId,
              context.runtime?.systemPrompt ?? '',
            );
            binding.configuration = runtimeSessionConfigurationKey(context.runtime);
            binding.configurationWithoutModel = runtimeSessionConfigurationKey(
              context.runtime,
              false,
            );
          },
        }
      : {}),
    async send(input) {
      validateContext(input.context);
      const binding = sessions.get(input.runtimeSessionId);
      if (!binding || binding.owner !== JSON.stringify(input.context.owner))
        throw new Error('runtime_session_not_owned');
      if (binding.configuration !== runtimeSessionConfigurationKey(input.context.runtime))
        throw new Error('runtime_session_configuration_changed');
      if (runs.has(input.runId) || expiredRuns.has(input.runId))
        throw new Error('runtime_run_already_dispatched');
      // A durable Execution acceptance is not native dispatch. Reject at this last seam.
      if (input.context.latestStartAt !== undefined && Date.now() >= input.context.latestStartAt) {
        const receipt: RuntimeRunHandle = {
          runId: input.runId,
          attemptId: input.attemptId,
          nativeSessionId: binding.session.nativeSessionId,
          nativeRunId: null,
        };
        expiredRuns.set(input.runId, {
          receipt,
          state: 'cancelled',
          failureReason: 'background_start_expired',
        });
        bindRun(input.runId, true);
        return { ...receipt };
      }
      const info = await sdk.describe();
      const preparedInput = await preparePromptInput(input.context, info);
      if (preparedInput.kind === 'rejected') {
        const receipt: RuntimeRunHandle = {
          runId: input.runId,
          attemptId: input.attemptId,
          nativeSessionId: binding.session.nativeSessionId,
          nativeRunId: null,
        };
        expiredRuns.set(input.runId, {
          receipt,
          state: 'failed',
          failureReason: preparedInput.failureReason,
        });
        bindRun(input.runId, true);
        return { ...receipt };
      }
      const artifactRoot =
        input.context.artifactRoot ?? input.context.runtime?.cwd ?? bindingInput.artifactRoot;
      const origin =
        input.context.owner.kind === 'conversation'
          ? {
              conversationId: input.context.owner.conversationId,
              runtimeKind: profile.kind,
              permission: input.context.runtime?.permission ?? null,
              ...(input.context.backgroundTask
                ? { backgroundTask: structuredClone(input.context.backgroundTask) }
                : {}),
              ...(binding.namespace === 'goal' ? { goalSession: true as const } : {}),
              runId: input.runId,
              ...(artifactRoot ? { artifactRoot } : {}),
              ...(input.context.agentDefinition?.workspace
                ? {
                    attachmentWorkspace: input.context.agentDefinition.workspace,
                  }
                : {}),
              ...(input.context.additionalSkillWorkspace
                ? { additionalSkillWorkspace: input.context.additionalSkillWorkspace }
                : {}),
              ...(input.context.runTrigger
                ? { trigger: structuredClone(input.context.runTrigger) }
                : {}),
              ...(input.context.freshBackground ? { freshBackground: true as const } : {}),
              ...(input.context.replyToRunId ? { replyToRunId: input.context.replyToRunId } : {}),
            }
          : undefined;
      const previousOrigin = toolOrigins.get(input.runtimeSessionId);
      if (origin) toolOrigins.set(input.runtimeSessionId, origin);
      const clearOrigin = () => {
        if (toolOrigins.get(input.runtimeSessionId) === origin)
          toolOrigins.delete(input.runtimeSessionId);
      };
      const denial = goalContactDenial(binding.namespace === 'goal', input.context.runTrigger);
      let handle: RunHandle;
      try {
        // Tools may execute before startRun returns or before its acceptance is observed.
        bindingInput.beginRun?.(input.runId, binding.namespace);
        const trigger = input.context.runTrigger?.kind;
        const diagnosticActivity =
          trigger && trigger !== 'human' && binding.namespace === 'goal'
            ? 'goal'
            : trigger === 'event'
              ? 'event'
              : binding.namespace === 'direct' && (trigger === 'platform' || trigger === 'session')
                ? 'proactive'
                : 'other';
        const goal = input.context.goalContextSnapshot;
        const range = input.context.historyUserRange;
        const historyText =
          range && input.context.instruction.slice(range.start, range.start + range.length);
        handle = sdk.startRun(input.runtimeSessionId, input.context.instruction, {
          ...(denial ? { userInputDeniedReason: denial } : {}),
          diagnosticActivity,
          ...(historyText !== undefined && {
            historyUserText:
              preparedInput.kind === 'blocks'
                ? (preparedInput.historyUserText ?? historyText)
                : historyText,
          }),
          ...(origin
            ? {
                diagnosticConversation: {
                  scope: dataScopeKey(trusted.scope),
                  id: origin.conversationId,
                  title: input.context.conversationTitle?.slice(0, 120) ?? '',
                  ...(goal
                    ? { goalId: goal.goalId, goalTitle: goal.definition.title.slice(0, 120) }
                    : {}),
                },
              }
            : {}),
          ...(preparedInput.kind === 'blocks' ? { inputBlocks: preparedInput.blocks } : {}),
        });
      } catch (error) {
        if (previousOrigin) toolOrigins.set(input.runtimeSessionId, previousOrigin);
        else clearOrigin();
        throw error;
      }
      void handle.result.then(clearOrigin, clearOrigin);
      const receipt: RuntimeRunHandle = {
        runId: input.runId,
        attemptId: input.attemptId,
        nativeSessionId: binding.session.nativeSessionId,
        nativeRunId: null,
      };
      runs.set(input.runId, { handle, receipt, approvals: new Map() });
      bindRun(input.runId, true);
      // Rejected acknowledgement also has an ordered event with dispatch certainty.
      const acknowledged = await handle.accepted.catch(() => undefined);
      receipt.nativeRunId = acknowledged?.nativeRunId ?? null;
      return { ...receipt };
    },
    async *observe(handle, afterSequence = 0) {
      const expired = expiredRuns.get(handle.runId);
      if (expired) {
        if (
          expired.receipt.attemptId !== handle.attemptId ||
          expired.receipt.nativeSessionId !== handle.nativeSessionId ||
          expired.receipt.nativeRunId !== handle.nativeRunId
        )
          throw new Error('runtime_run_not_owned');
        if (afterSequence < 1)
          yield {
            nativeRunId: null,
            sequence: 1,
            type: 'terminal',
            state: expired.state,
            failureReason: expired.failureReason,
          };
        return;
      }
      const run = native(handle);
      for await (const event of run.events({ afterSequence })) {
        const base = { nativeRunId: handle.nativeRunId, sequence: event.sequence };
        let mapped: RuntimeEvent | undefined;
        switch (event.type) {
          case 'run.accepted':
            mapped = { ...base, type: 'accepted' };
            break;
          case 'run.started':
            mapped = { ...base, type: 'started' };
            break;
          case 'usage.updated':
            mapped = { ...base, type: 'token_usage', usage: event.usage };
            break;
          case 'context.compacted':
            mapped = { ...base, type: 'context_compacted' };
            break;
          case 'run.retrying':
            mapped = { ...base, type: 'retrying', active: event.active };
            break;
          case 'text.delta':
          case 'text.replace':
            mapped = {
              ...base,
              type: 'text',
              text: event.text,
              itemId: event.itemId,
              mode: event.type === 'text.delta' ? 'append' : 'replace',
            };
            break;
          case 'tool.started':
            mapped = {
              ...base,
              type: 'tool_started',
              callId: event.callId,
              name: event.name,
              ...(event.input === undefined ? {} : { input: event.input }),
            };
            break;
          case 'tool.completed':
            mapped = {
              ...base,
              type: 'tool_completed',
              callId: event.callId,
              name: event.name,
              failed: event.failed,
              ...(event.errorCode === undefined ? {} : { errorCode: event.errorCode }),
              ...(event.output === undefined ? {} : { output: event.output }),
              ...(event.result === undefined ? {} : { result: event.result }),
            };
            break;
          case 'user-input.requested':
            mapped = { ...base, type: 'user_input_required', request: event.request };
            break;
          case 'user-input.resolved':
            mapped = {
              ...base,
              type: 'user_input_resolved',
              requestId: event.requestId,
              reason: event.reason,
            };
            break;
          case 'approval.requested':
            runs.get(handle.runId)!.approvals.set(event.request.id, {
              request: structuredClone(event.request),
              deciding: false,
            });
            mapped = {
              ...base,
              type: 'approval_required',
              approvalRef: event.request.id,
              request: structuredClone(event.request),
            };
            break;
          case 'approval.resolved':
            runs.get(handle.runId)!.approvals.delete(event.approvalId);
            mapped = {
              ...base,
              type: 'approval_resolved',
              approvalRef: event.approvalId,
              // The session scope is a native detail; the event only records allowed or denied.
              decision: event.decision === 'allow-session' ? 'allow' : event.decision,
            };
            break;
          case 'steer.updated':
            mapped = {
              ...base,
              type: 'steer_updated',
              inputId: event.inputId,
              ...(event.attemptId !== undefined ? { attemptId: event.attemptId } : {}),
              receipt: event.receipt,
            };
            break;
          case 'run.finished':
          case 'run.unknown':
            runs.get(handle.runId)!.approvals.clear();
            mapped = {
              ...base,
              type: 'terminal',
              state: state(event.result.status),
              ...(event.result.failureReason ? { failureReason: event.result.failureReason } : {}),
              ...(event.result.failureDetails && event.result.status === 'failed'
                ? {
                    failureDetails: (
                      redactDiagnostics(event.result.failureDetails) as string
                    ).slice(0, 4000),
                  }
                : {}),
            };
            break;
          case 'run.rejected':
            runs.get(handle.runId)!.approvals.clear();
            mapped = {
              ...base,
              type: 'terminal',
              state: event.outcomeUnknown ? 'unknown_outcome' : 'failed',
              failureReason: event.outcomeUnknown ? 'runtime_connection_lost' : 'runtime_rejected',
            };
            break;
        }
        if (mapped) yield mapped;
      }
    },
    async steer(handle, instruction, options) {
      try {
        return await sdk.steer(native(handle).id, instruction, options);
      } catch (error) {
        if (error instanceof RunNotActiveError)
          return { status: 'not_supported', reason: 'run_not_active' };
        throw error;
      }
    },
    async interrupt(handle) {
      return sdk.interrupt(native(handle).id);
    },
    async respondUserInput(handle, id, answers) {
      sdk.respondUserInput(native(handle).id, id, answers);
    },
    async respondApproval(handle, id, decision) {
      const run = native(handle);
      const approvals = runs.get(handle.runId)!.approvals;
      const pending = approvals.get(id);
      if (pending?.deciding) throw new Error('runtime_approval_in_progress');
      if (decision !== 'allow-always') {
        await sdk.respondApproval(run.id, id, decision);
        return;
      }
      if (pending?.request.kind === 'command' || pending?.request.kind === 'file-change') {
        await sdk.respondApproval(run.id, id, 'allow-session');
        return;
      }
      if (!pending) throw new Error('runtime_approval_not_pending');
      pending.deciding = true;
      try {
        {
          const details = computerUseApprovalDetails(pending.request.details);
          if (
            profile.kind !== 'codex' ||
            pending.request.kind !== 'tool' ||
            pending.request.source !== 'native' ||
            !details?.persistable ||
            !options.computerUseAccess
          )
            throw new Error('runtime_approval_persistence_not_available');
          await options.computerUseAccess.remember(trusted, {
            profileId: profile.profileId,
            server: details.server,
            appId: details.appId,
            appName: details.appName,
          });
        }
        await sdk.respondApproval(run.id, id, decision === 'allow-always' ? 'allow' : decision);
      } finally {
        pending.deciding = false;
      }
    },
    async reconcile(handle) {
      const expired = expiredRuns.get(handle.runId);
      if (expired) {
        if (
          expired.receipt.attemptId !== handle.attemptId ||
          expired.receipt.nativeSessionId !== handle.nativeSessionId ||
          expired.receipt.nativeRunId !== handle.nativeRunId
        )
          throw new Error('runtime_run_not_owned');
        return { state: expired.state, failureReason: expired.failureReason };
      }
      const run = native(handle);
      const binding = runs.get(handle.runId)!;
      let result: RunResult;
      try {
        result = binding.reconciled ?? (await run.result);
      } catch (error) {
        const session = sdk.getSession(run.sessionId);
        if (!session.outcomeUnknown) throw error;
        if (session.pendingRunId && session.pendingRunId !== handle.nativeRunId) throw error;
        result = { status: 'unknown', nativeId: handle.nativeRunId ?? '', text: '' };
      }
      if (
        result.status === 'unknown' &&
        declared.capabilities['turn.reconcile'].status === 'supported'
      ) {
        const session = sdk.getSession(run.sessionId);
        if (session.outcomeUnknown && result.nativeId && session.pendingRunId === result.nativeId)
          result = await sdk.reconcileRun(session.id, result.nativeId);
      }
      // The original handle still contains its unknown result after native reconciliation.
      if (result.status !== 'unknown') binding.reconciled = result;
      return {
        state: state(result.status),
        ...(result.status === 'completed' ? { text: result.text } : {}),
        ...(result.failureReason ? { failureReason: result.failureReason } : {}),
        ...(result.failureDetails && result.status === 'failed'
          ? {
              failureDetails: (redactDiagnostics(result.failureDetails) as string).slice(0, 4000),
            }
          : {}),
      };
    },
    async reconcilePersisted(handle) {
      if (runs.has(handle.runId) || expiredRuns.has(handle.runId)) return adapter.reconcile(handle);
      if (!handle.nativeRunId) return { state: 'unknown_outcome' };
      // Only inspect the stored native identity; do not resume or dispatch a turn.
      const result = await sdk.reconcilePersisted(handle.nativeSessionId, handle.nativeRunId);
      if (!result) return { state: 'unknown_outcome' };
      if (result.nativeId !== handle.nativeRunId) throw new Error('runtime_run_identity_mismatch');
      return {
        state: state(result.status),
        ...(result.status === 'completed' ? { text: result.text } : {}),
        ...(result.failureReason ? { failureReason: result.failureReason } : {}),
        ...(result.failureDetails && result.status === 'failed'
          ? {
              failureDetails: (redactDiagnostics(result.failureDetails) as string).slice(0, 4000),
            }
          : {}),
      };
    },
    async closeSession(session) {
      const binding = sessions.get(session.runtimeSessionId);
      if (!binding || binding.session.nativeSessionId !== session.nativeSessionId)
        throw new Error('runtime_session_not_owned');
      await sdk.closeSession(session.runtimeSessionId);
      toolOrigins.delete(session.runtimeSessionId);
      sessions.delete(session.runtimeSessionId);
      bindingInput.bindSession(session.runtimeSessionId, false);
      for (const [id, run] of runs)
        if (run.handle.sessionId === session.runtimeSessionId) {
          sdk.releaseRun(run.handle.id);
          runs.delete(id);
          bindRun(id, false);
        }
      for (const [id, expired] of expiredRuns)
        if (expired.receipt.nativeSessionId === session.nativeSessionId) {
          expiredRuns.delete(id);
          bindRun(id, false);
        }
    },
  };
  function validateContext(pack: import('@hi-harness/contracts').ContextPack) {
    if (dataScopeKey(pack.scope) !== dataScopeKey(trusted.scope))
      throw new Error('runtime_scope_mismatch');
    if (
      pack.agentDefinition &&
      dataScopeKey(pack.agentDefinition.scope) !== dataScopeKey(trusted.scope)
    )
      throw new Error('agent_scope_mismatch');
  }
  return {
    adapter,
    idle: () => sessions.size === 0 && pendingSessions === 0,
    resolveToolOrigin(sessionId) {
      const binding =
        sessions.get(sessionId) ??
        [...sessions.values()].find((item) => item.session.nativeSessionId === sessionId);
      const origin = binding && toolOrigins.get(binding.session.runtimeSessionId);
      return origin ? structuredClone(origin) : null;
    },
    async close() {
      stopSubagents?.();
      for (const binding of [...sessions.values()]) {
        if (!sdk.getSession(binding.session.runtimeSessionId).outcomeUnknown)
          await adapter.closeSession(binding.session);
      }
    },
  };
}
