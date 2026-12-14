import { randomUUID } from 'node:crypto';
import { dataScopeKey, type DataScope } from '@hi-harness/contracts';
import type { EntityScope, LogicalMutationBatch } from './mutations.js';
import { parseStreamKey } from './stream-key.js';

export interface PlanningVersions {
  readonly goalsVersion: string;
  readonly tasksVersion: string;
}

const MAX_TRACKED_ENTRIES = 1024;

function resolveDataScope(scope: EntityScope, batch: LogicalMutationBatch): DataScope | null {
  if (
    typeof scope.tenantId === 'string' &&
    scope.tenantId.length > 0 &&
    typeof scope.accountId === 'string' &&
    scope.accountId.length > 0 &&
    typeof scope.agentId === 'string' &&
    scope.agentId.length > 0
  ) {
    return {
      tenantId: scope.tenantId,
      accountId: scope.accountId,
      agentId: scope.agentId,
    };
  }
  const parsed = parseStreamKey(batch.streamKey);
  return parsed.domain === 'shared' ? null : parsed.scope;
}

/**
 * Process-level version tracker for `goalsVersion` and `tasksVersion` per `(scope, principalId)`.
 * Keeps list invalidation fast in exclusive mode and automatically resets on `switchPrimary`.
 */
export class InMemoryVersionTracker {
  private readonly readers = new Map<string, { goalsVersion: string; tasksVersion: string }>();
  private readonly scopeGoals = new Map<string, string>();
  private readonly scopeTasks = new Map<string, string>();

  constructor(private readonly exclusive = true) {}

  get(scope: DataScope, principalId: string): PlanningVersions {
    const scopeKey = dataScopeKey(scope);
    if (!this.exclusive) {
      return { goalsVersion: randomUUID(), tasksVersion: randomUUID() };
    }
    const key = JSON.stringify([scopeKey, principalId]);
    let tokens = this.readers.get(key);
    if (!tokens) {
      if (this.readers.size >= MAX_TRACKED_ENTRIES) this.reset();
      tokens = { goalsVersion: randomUUID(), tasksVersion: randomUUID() };
      this.readers.set(key, tokens);
    }
    return {
      goalsVersion: tokens.goalsVersion + (this.scopeGoals.get(scopeKey) ?? ''),
      tasksVersion: tokens.tasksVersion + (this.scopeTasks.get(scopeKey) ?? ''),
    };
  }

  bumpGoals(scope: DataScope, principalId?: string): void {
    if (!this.exclusive) return;
    const scopeKey = dataScopeKey(scope);
    if (principalId !== undefined) {
      const tokens = this.readers.get(JSON.stringify([scopeKey, principalId]));
      if (tokens) tokens.goalsVersion = randomUUID();
      return;
    }
    if (this.scopeGoals.size >= MAX_TRACKED_ENTRIES) this.reset();
    this.scopeGoals.set(scopeKey, randomUUID());
  }

  bumpTasks(scope: DataScope, principalId?: string): void {
    if (!this.exclusive) return;
    const scopeKey = dataScopeKey(scope);
    if (principalId !== undefined) {
      const tokens = this.readers.get(JSON.stringify([scopeKey, principalId]));
      if (tokens) tokens.tasksVersion = randomUUID();
      return;
    }
    if (this.scopeTasks.size >= MAX_TRACKED_ENTRIES) this.reset();
    this.scopeTasks.set(scopeKey, randomUUID());
  }

  /** Automatically bumps `goalsVersion` / `tasksVersion` when a committed batch mutates planning entities. */
  applyBatch(batch: LogicalMutationBatch): void {
    if (!this.exclusive) return;
    for (const mutation of batch.mutations) {
      if (mutation.op !== 'entity.put' && mutation.op !== 'entity.delete') continue;
      if (mutation.entityType === 'goal' || mutation.entityType === 'goal_session') {
        const scope = resolveDataScope(mutation.scope, batch);
        if (!scope) continue;
        const owner =
          mutation.op === 'entity.put'
            ? typeof mutation.state['ownerPrincipalId'] === 'string'
              ? mutation.state['ownerPrincipalId']
              : undefined
            : typeof mutation.ownerPrincipalId === 'string'
              ? mutation.ownerPrincipalId
              : undefined;
        this.bumpGoals(scope, owner);
      } else if (mutation.entityType === 'task' || mutation.entityType === 'task_confirmation') {
        const scope = resolveDataScope(mutation.scope, batch);
        if (!scope) continue;
        const owner =
          mutation.op === 'entity.put'
            ? typeof mutation.state['ownerPrincipalId'] === 'string'
              ? mutation.state['ownerPrincipalId']
              : undefined
            : typeof mutation.ownerPrincipalId === 'string'
              ? mutation.ownerPrincipalId
              : undefined;
        this.bumpTasks(scope, owner);
      }
    }
  }

  /** Clears all cached version tokens (MUST be called on `switchPrimary`). */
  reset(): void {
    this.readers.clear();
    this.scopeGoals.clear();
    this.scopeTasks.clear();
  }
}
