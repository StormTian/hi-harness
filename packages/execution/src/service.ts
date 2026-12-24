import { createHash, randomUUID } from 'node:crypto';
import { setImmediate } from 'node:timers/promises';
import { dataScopeKey } from '@hi-harness/contracts';
import type {
  RequestContext,
  Run,
  RunOwner,
  RuntimeAdapter,
  RuntimeRunHandle,
} from '@hi-harness/contracts';
import type { ExecutionService, ExecutionServiceOptions } from './api.js';

interface RecordValue {
  principalId: string;
  run: Run;
  native?: RuntimeRunHandle;
  /** Absent only in records written before persisted native reconciliation. */
  runtimeProfileId?: string;
  requestHash: string;
}
interface Job {
  adapter?: RuntimeAdapter;
  handle?: RuntimeRunHandle;
  work: Promise<void>;
}
const eventSliceMs = 16;
const collection = 'conversation-executions';
const active = (run: Run) =>
  ['queued', 'starting', 'running', 'awaiting_approval', 'cancelling'].includes(run.state);
export function createExecutionService(options: ExecutionServiceOptions): ExecutionService {
  const jobs = new Map<string, Job>();
  const unresolved = new Map<string, Job>();
  const reconciling = new Map<string, Promise<Run>>();
  let closed = false;
  const key = (context: RequestContext, id: string) =>
    JSON.stringify([dataScopeKey(context.scope), context.principalId, id]);
  async function read(context: RequestContext, id: string) {
    const row = await options.storage.transaction(context, (t) =>
      t.get<RecordValue>(collection, id),
    );
    if (row && row.value.principalId !== context.principalId)
      throw new Error('execution_forbidden');
    return row;
  }
  async function update(
    context: RequestContext,
    id: string,
    change: (record: RecordValue) => void,
  ) {
    return options.storage.transaction(context, async (t) => {
      const row = await t.get<RecordValue>(collection, id);
      if (!row || row.value.principalId !== context.principalId)
        throw new Error('execution_not_found');
      change(row.value);
      await t.put(collection, { id, expectedRevision: row.revision, value: row.value });
      return row.value;
    });
  }
  const service: ExecutionService = {
    async submit(context, input) {
      if (closed) throw new Error('execution_closed');
      if (dataScopeKey(context.scope) !== dataScopeKey(input.context.scope))
        throw new Error('execution_scope_mismatch');
      if (input.owner.kind !== 'conversation') throw new Error('unsupported_run_owner');
      if (
        input.context.owner.kind !== 'conversation' ||
        input.owner.conversationId !== input.context.owner.conversationId ||
        !input.idempotencyKey
      )
        throw new Error('execution_owner_mismatch');
      const requestHash = createHash('sha256').update(JSON.stringify(input)).digest('hex');
      const id = executionRunId(context, input.owner, input.idempotencyKey);
      let created = false;
      const run = await options.storage.transaction(context, async (t) => {
        const previous = await t.get<RecordValue>(collection, id);
        if (previous) {
          if (previous.value.principalId !== context.principalId)
            throw new Error('execution_forbidden');
          if (previous.value.requestHash !== requestHash)
            throw new Error('execution_idempotency_conflict');
          return previous.value.run;
        }
        const run: Run = {
          scope: structuredClone(context.scope),
          runId: id,
          attemptId: randomUUID(),
          owner: structuredClone(input.owner),
          state: 'starting',
          runtimeSessionId: input.runtimeSessionId,
        };
        await t.put(collection, {
          id,
          expectedRevision: null,
          value: {
            principalId: context.principalId,
            requestHash,
            run,
            runtimeProfileId: input.runtimeProfileId,
          } satisfies RecordValue,
        });
        created = true;
        return run;
      });
      if (created) {
        const job: Job = { work: Promise.resolve() };
        jobs.set(key(context, id), job);
        job.work = (async () => {
          let knownTerminal = false;
          let observedTerminal = false;
          let dispatchStarted = false;
          try {
            const profile = options.runtimes
              .list(context)
              .find((p) => p.profileId === input.runtimeProfileId);
            if (!profile) throw new Error('runtime_profile_forbidden');
            job.adapter =
              options.runtimes.boundSessionAdapter?.(
                context,
                profile.profileId,
                input.runtimeSessionId,
              ) ?? (await options.runtimes.acquire(context, profile));
            dispatchStarted = true;
            job.handle = await job.adapter.send({
              runId: id,
              attemptId: run.attemptId!,
              runtimeSessionId: input.runtimeSessionId,
              context: input.context,
            });
            await update(context, id, (r) => {
              r.native = job.handle!;
            });
            const pendingApprovals = new Set<string>();
            let yieldAt = performance.now() + eventSliceMs;
            for await (const event of job.adapter.observe(job.handle)) {
              if (event.type === 'approval_required') pendingApprovals.add(event.approvalRef);
              if (event.type === 'approval_resolved') pendingApprovals.delete(event.approvalRef);
              await options.onEvent(context, input.owner, id, event);
              await update(context, id, (r) => {
                if (event.type === 'terminal') {
                  r.run.state = event.state;
                  observedTerminal = true;
                  knownTerminal = event.state !== 'unknown_outcome';
                } else if (event.type === 'started')
                  r.run.state = pendingApprovals.size ? 'awaiting_approval' : 'running';
                else if (event.type === 'approval_required') r.run.state = 'awaiting_approval';
                else if (event.type === 'approval_resolved')
                  r.run.state = pendingApprovals.size ? 'awaiting_approval' : 'running';
              });
              // A buffered adapter and synchronous SQLite can drain entirely in microtasks.
              // Give other turns' I/O and deadlines a chance between committed events.
              if (event.type !== 'terminal' && performance.now() >= yieldAt) {
                await setImmediate();
                yieldAt = performance.now() + eventSliceMs;
              }
            }
            if (!observedTerminal) throw new Error('execution_stream_ended_without_result');
          } catch {
            if (!observedTerminal) {
              const state = dispatchStarted ? 'unknown_outcome' : 'failed';
              await options.onEvent(context, input.owner, id, {
                nativeRunId: job.handle?.nativeRunId ?? null,
                sequence: 0,
                type: 'terminal',
                state,
                failureReason: dispatchStarted
                  ? 'runtime_connection_lost'
                  : 'runtime_preparation_failed',
              });
              await update(context, id, (r) => {
                r.run.state = state;
              });
              knownTerminal = state === 'failed';
            }
          } finally {
            if (!knownTerminal && job.adapter && job.handle) unresolved.set(key(context, id), job);
            jobs.delete(key(context, id));
          }
        })().catch(() => {
          /* Persisted native state is retained; never redispatch a failed delivery. */
        });
      }
      return structuredClone(run);
    },
    async get(context, id) {
      let record = (await read(context, id))?.value;
      if (!record) return null;
      if (active(record.run) && !jobs.has(key(context, id))) {
        record = await update(context, id, (r) => {
          r.run.state = 'unknown_outcome';
        });
      }
      return structuredClone(record.run);
    },
    async canSteerCurrent(context, id) {
      if (!(await read(context, id))) throw new Error('execution_not_found');
      const job = jobs.get(key(context, id));
      if (!job?.adapter || !job.handle) return false;
      return (await job.adapter.capabilities(job.handle)).supportsCurrentRunSteer === true;
    },
    async steer(context, id, instruction, options) {
      if (typeof instruction !== 'string' || !instruction.trim())
        throw new Error('execution_instruction_required');
      if (!(await read(context, id))) throw new Error('execution_not_found');
      const job = jobs.get(key(context, id));
      if (!job?.adapter || !job.handle)
        return { status: 'not_supported', reason: 'run_not_active' };
      return job.adapter.steer(job.handle, instruction, options);
    },
    async cancel(context, id) {
      await read(context, id);
      const job = jobs.get(key(context, id));
      if (!job?.adapter || !job.handle) throw new Error('execution_control_unavailable');
      const receipt = await job.adapter.interrupt(job.handle);
      if (receipt.status !== 'accepted') throw new Error('execution_control_unconfirmed');
      return service.reconcile(context, id);
    },
    async reconcile(context, id, profileId) {
      const run = await service.get(context, id);
      if (!run) throw new Error('execution_not_found');
      const k = key(context, id);
      const job = unresolved.get(k);
      if (run.state === 'unknown_outcome') {
        let pending = reconciling.get(k);
        if (!pending) {
          pending = (async () => {
            let handle = job?.handle;
            let inspect: () => ReturnType<RuntimeAdapter['reconcile']>;
            if (job?.adapter && handle) {
              inspect = () => job.adapter!.reconcile(handle!);
            } else {
              const record = (await read(context, id))!.value;
              if (record.runtimeProfileId && profileId && record.runtimeProfileId !== profileId)
                throw new Error('execution_profile_mismatch');
              const selected = record.runtimeProfileId ?? profileId;
              if (!record.native?.nativeRunId || !selected) return run;
              const profile = options.runtimes.list(context).find((p) => p.profileId === selected);
              if (!profile) throw new Error('runtime_profile_forbidden');
              const adapter = await options.runtimes.acquire(context, profile);
              if (!adapter.reconcilePersisted) return run;
              handle = record.native;
              inspect = () => adapter.reconcilePersisted!(handle!);
            }
            const result = await inspect();
            if (!['succeeded', 'failed', 'cancelled'].includes(result.state)) return run;
            if (result.state === 'succeeded' && result.text !== undefined)
              await options.onEvent(context, run.owner, id, {
                sequence: 0,
                nativeRunId: handle.nativeRunId,
                type: 'text',
                itemId: 'reconciled-' + id,
                mode: 'replace',
                text: result.text,
              });
            await options.onEvent(context, run.owner, id, {
              sequence: 0,
              nativeRunId: handle.nativeRunId,
              type: 'terminal',
              state: result.state as 'succeeded' | 'failed' | 'cancelled',
              ...(result.failureReason ? { failureReason: result.failureReason } : {}),
              ...(result.failureDetails ? { failureDetails: result.failureDetails } : {}),
            });
            const record = await update(context, id, (r) => {
              r.run.state = result.state;
            });
            unresolved.delete(k);
            return structuredClone(record.run);
          })().finally(() => reconciling.delete(k));
          reconciling.set(k, pending);
        }
        return pending;
      }
      return run;
    },
    async respondUserInput(context, id, requestId, answers) {
      if (!(await read(context, id))) throw new Error('execution_not_found');
      const job = jobs.get(key(context, id));
      if (!job?.handle || !job.adapter?.respondUserInput)
        throw new Error('execution_control_unavailable');
      await job.adapter.respondUserInput(job.handle, requestId, answers);
    },
    async respondApproval(context, id, approvalId, decision) {
      await read(context, id);
      const job = jobs.get(key(context, id));
      if (!job?.adapter || !job.handle) throw new Error('execution_control_unavailable');
      await job.adapter.respondApproval(job.handle, approvalId, decision);
    },
    isIdle() {
      return jobs.size === 0 && unresolved.size === 0 && reconciling.size === 0;
    },
    async close() {
      closed = true;
      for (const job of jobs.values())
        if (job.adapter && job.handle) await job.adapter.interrupt(job.handle).catch(() => {});
      await Promise.allSettled([...jobs.values()].map((j) => j.work));
      await Promise.allSettled(reconciling.values());
      unresolved.clear();
    },
  };
  return service;
}

/** Stable identity shared by the message owner and dispatcher, computed in one place. */
export function executionRunId(
  context: RequestContext,
  owner: RunOwner,
  idempotencyKey: string,
): string {
  if (owner.kind !== 'conversation') throw new Error('unsupported_run_owner');
  return createHash('sha256')
    .update(
      JSON.stringify([
        dataScopeKey(context.scope),
        context.principalId,
        owner.conversationId,
        idempotencyKey,
      ]),
    )
    .digest('hex');
}
