import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { describe, it } from 'node:test';
import { ApplicationError } from '@hi-harness/contracts';
import {
  StorageClosedError,
  StorageManager,
  TopologyCoordinator,
  agentStreamKey,
  parseStreamKey,
} from '../dist/index.js';

const scopeA = { tenantId: 'tenant-1', accountId: 'acct-1', agentId: 'agent-a' };
const scopeB = { tenantId: 'tenant-1', accountId: 'acct-1', agentId: 'agent-b' };

const ctxA = {
  scope: scopeA,
  principalId: 'user-1',
};
const ctxB = {
  scope: scopeB,
  principalId: 'user-1',
};
const accountCtx = {
  scope: { tenantId: 'tenant-1', accountId: 'acct-1' },
  principalId: 'user-1',
};

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function keyStr(key) {
  return typeof key === 'string' ? key : JSON.stringify(key);
}

function scopeTuple(scope) {
  return `${scope.tenantId ?? ''}\0${scope.accountId ?? ''}\0${scope.agentId ?? ''}`;
}

function entityMapKey(scope, key) {
  return `${scopeTuple(scope)}\0${keyStr(key)}`;
}

function cloneState(value) {
  return structuredClone(value);
}

function toCanonical(map) {
  return [...map.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([k, v]) => {
      if (v && typeof v === 'object' && v.__blobs) {
        const encodedBlobs = {};
        for (const [bk, bv] of Object.entries(v.__blobs)) {
          encodedBlobs[bk] = Buffer.from(bv).toString('base64');
        }
        return [k, { ...v, __blobs: encodedBlobs }];
      }
      return [k, v];
    });
}

/**
 * Pure in-memory heterogeneous `StorageBackend` implementing `reader` + the exact 4-primitive
 * `writer.apply`/`applyBatch` (`record.put`, `record.delete`, `entity.put`, `entity.delete`).
 * ZERO SQLite.
 */
function createInMemoryBackend(id, options = {}) {
  const records = new Map(); // `${scopeTuple}\0${collection}\0${id}` -> { scope, collection, id, revision, value }
  const entities = {
    outbox: new Map(),
    account: new Map(),
    account_profile: new Map(),
    account_avatar: new Map(),
    account_session: new Map(),
    guest_space: new Map(),
    goal: new Map(),
    goal_session: new Map(),
    task: new Map(),
    task_confirmation: new Map(),
    goal_progress: new Map(),
    memory_document: new Map(),
    memory_operation: new Map(),
    memory_chunk: new Map(),
    memory_vector: new Map(),
    memory_graph: new Map(),
    memory_job: new Map(),
    memory_link: new Map(),
    memory_graph_setting: new Map(),
    recent_message: new Map(),
    recent_window: new Map(),
    recent_jsonl_import: new Map(),
    recent_jsonl_chunk: new Map(),
    model_usage: new Map(),
    prompt_capture_setting: new Map(),
    prompt_capture: new Map(),
  };

  const appliedBatches = [];
  let closed = false;

  const recKey = (scope, collection, recId) => `${scopeTuple(scope)}\0${collection}\0${recId}`;

  const matchScope = (storedScope, queryScope) =>
    (queryScope.tenantId === undefined || storedScope.tenantId === queryScope.tenantId) &&
    (queryScope.accountId === undefined || storedScope.accountId === queryScope.accountId) &&
    (queryScope.agentId === undefined || storedScope.agentId === queryScope.agentId);

  const applyOne = (batch, applyOptions = {}) => {
    appliedBatches.push(batch);
    const enforce = Boolean(applyOptions.enforceExpectedRevision);

    for (const m of batch.mutations) {
      if (m.op === 'record.put') {
        const k = recKey(m.scope, m.collection, m.id);
        const existing = records.get(k);
        if (enforce && m.expectedRevision !== undefined) {
          const currentRev = existing ? existing.revision : null;
          if (currentRev !== m.expectedRevision) {
            throw new ApplicationError('conflict', 'revision_conflict');
          }
        }
        records.set(k, {
          scope: { ...m.scope },
          collection: m.collection,
          id: m.id,
          revision: m.revision,
          value: cloneState(m.value),
        });
      } else if (m.op === 'record.delete') {
        records.delete(recKey(m.scope, m.collection, m.id));
      } else if (m.op === 'entity.put') {
        const store = entities[m.entityType];
        if (!store) throw new Error(`Unknown entityType: ${m.entityType}`);
        const k = entityMapKey(m.scope, m.key);
        const entry = {
          scope: { ...m.scope },
          key: m.key,
          state: cloneState(m.state),
          ...(m.blobs
            ? {
                __blobs: Object.fromEntries(
                  Object.entries(m.blobs).map(([bk, bv]) => [bk, new Uint8Array(bv)]),
                ),
              }
            : {}),
        };
        store.set(k, entry);
      } else if (m.op === 'entity.delete') {
        const store = entities[m.entityType];
        if (!store) throw new Error(`Unknown entityType: ${m.entityType}`);
        if (m.target.kind === 'key') {
          if (
            m.entityType === 'recent_jsonl_chunk' &&
            Array.isArray(m.target.key) &&
            m.target.key.length === 3
          ) {
            const [importId, line, part] = m.target.key;
            for (const [k, entry] of [...store.entries()]) {
              if (
                matchScope(entry.scope, m.scope) &&
                entry.state.importId === importId &&
                entry.state.line === line &&
                entry.state.part === part
              ) {
                store.delete(k);
              }
            }
          } else {
            store.delete(entityMapKey(m.scope, m.target.key));
          }
        } else if (m.target.kind === 'parent') {
          const pKey = m.target.parentKey;
          for (const [k, entry] of [...store.entries()]) {
            if (!matchScope(entry.scope, m.scope)) continue;
            if (m.entityType === 'account_session' && Array.isArray(pKey)) {
              if (entry.state.tenantId === pKey[0] && entry.state.accountId === pKey[1]) {
                store.delete(k);
              }
            } else if (m.entityType === 'memory_chunk' || m.entityType === 'memory_graph') {
              if (entry.state.memoryId === pKey) store.delete(k);
            } else if (m.entityType === 'memory_vector') {
              if (Array.isArray(pKey)) {
                if (entry.state.memoryId === pKey[0] && entry.state.profile === pKey[1]) {
                  store.delete(k);
                }
              } else if (entry.state.memoryId === pKey) {
                store.delete(k);
              }
            } else if (m.entityType === 'recent_jsonl_chunk') {
              if (entry.state.importId === pKey) store.delete(k);
            }
          }
        } else if (m.target.kind === 'before') {
          const { field, cutoff } = m.target;
          for (const [k, entry] of [...store.entries()]) {
            if (!matchScope(entry.scope, m.scope)) continue;
            const val = entry.state[field];
            if (typeof val === 'string' && val < cutoff) {
              store.delete(k);
            } else if (
              m.entityType === 'account_session' &&
              typeof val === 'string' &&
              val <= cutoff
            ) {
              store.delete(k);
            }
          }
        }
      }
    }
  };

  const toGoalRecord = (state) => ({
    scope: {
      tenantId: state.tenantId,
      accountId: state.accountId,
      agentId: state.agentId,
    },
    goalId: state.goalId,
    goalSessionId: state.goalSessionId,
    ownerPrincipalId: state.ownerPrincipalId,
    homeConversationId: state.homeConversationId,
    title: state.title,
    description: state.description,
    kind: state.kind,
    domain: state.domain,
    doneWhen: [...state.doneWhen],
    rules: [...state.rules],
    state: state.state,
    revision: state.revision,
    generation: state.generation,
    createdAt: state.createdAt,
    updatedAt: state.updatedAt,
  });

  const toTaskRecord = (scope, state) => {
    const blockedBy = [];
    for (const depId of state.dependsOn) {
      const dep = entities.task.get(entityMapKey(scope, depId));
      if (dep && dep.state.state !== 'done') blockedBy.push(depId);
    }
    return {
      taskId: state.taskId,
      goalId: state.goalId,
      conversationId: state.conversationId,
      worker: state.worker,
      title: state.title,
      description: state.description,
      doneWhen: [...state.doneWhen],
      dependsOn: [...state.dependsOn],
      blockedBy,
      checkAt: state.checkAt,
      dueAt: state.dueAt,
      state: state.state,
      confirmation: state.confirmation ? cloneState(state.confirmation) : null,
      revision: state.revision,
      createdAt: state.createdAt,
      updatedAt: state.updatedAt,
    };
  };

  const toProgressRecord = (state) => ({
    progressId: state.progressId,
    subject: { type: state.subjectType, id: state.subjectId },
    summary: state.summary,
    content: state.content,
    recordedAt: state.recordedAt,
    actor: { type: state.actorType, id: state.actorId },
    ...(state.runId === null ? {} : { runId: state.runId }),
    evidenceRefs: [...state.evidenceRefs],
    ...(state.card === null ? {} : { card: cloneState(state.card) }),
  });

  const toMemoryDocument = (state) => {
    const active = state.status === 'active';
    const chan = (kind) => {
      const st = active ? state[`${kind}State`] : 'disabled';
      const prof = state[`${kind}Profile`];
      const reason = active ? state[`${kind}Reason`] : 'deleted';
      return {
        state: st,
        ...(st === 'ready' ? { indexedRevision: state.revision } : {}),
        ...(typeof prof === 'string' ? { indexVersion: prof } : {}),
        ...(typeof reason === 'string' ? { reason } : {}),
      };
    };
    return {
      memoryId: state.memoryId,
      revision: state.revision,
      status: state.status,
      document: state.document === null ? null : cloneState(state.document),
      contentHash: state.contentHash,
      createdAt: state.createdAt,
      updatedAt: state.updatedAt,
      index: {
        keyword: active
          ? {
              state: 'ready',
              indexedRevision: state.revision,
              indexVersion: state.keywordVersion,
            }
          : { state: 'disabled', reason: 'deleted' },
        vector: chan('vector'),
        graph: chan('graph'),
      },
    };
  };

  const toMemoryJobRow = (scope, state) => ({
    jobId: state.jobId,
    scope: { ...scope },
    kind: state.kind,
    profile: state.profile,
    memoryId: state.memoryId,
    revision: state.revision,
    state: state.state,
    claimToken: state.claimToken,
    context: cloneState(state.context),
    reason: state.reason ?? null,
    createdAt: state.createdAt,
    updatedAt: state.updatedAt,
  });

  const toRecentMessageRow = (scope, state) => ({
    id: state.id,
    scope: { ...scope },
    sourceKind: state.sourceKind,
    connectionId: state.connectionId,
    conversationId: state.conversationId,
    sourceMessageId: state.sourceMessageId,
    sourceRevision: state.sourceRevision,
    sentAt: state.sentAt,
    expiresAt: state.expiresAt,
    threadKey: state.threadKey,
    authorId: state.authorId,
    authorRole: state.authorRole,
    replyToMessageId: state.replyToMessageId,
    windowId: state.windowId,
    state: state.state,
    body: state.body,
  });

  const toRecentWindowRow = (scope, state) => ({
    windowId: state.windowId,
    scope: { ...scope },
    sourceKind: state.sourceKind,
    connectionId: state.connectionId,
    conversationId: state.conversationId,
    threadKey: state.threadKey,
    state: state.state,
    revision: state.revision,
    openedAt: state.openedAt,
    lastReceivedAt: state.lastReceivedAt,
    sealedAt: state.sealedAt,
    claimToken: state.claimToken,
    leaseUntil: state.leaseUntil,
  });

  const reader = {
    async maxSeq(entityType) {
      const store = entities[entityType];
      let max = 0;
      for (const entry of store.values()) {
        const val =
          entityType === 'goal_progress'
            ? entry.state.seq
            : entityType === 'recent_message'
              ? entry.state.id
              : entry.state.rowId;
        if (typeof val === 'number' && val > max) max = val;
      }
      return max;
    },

    records: {
      async get(scope, collection, recId) {
        const entry = records.get(recKey(scope, collection, recId));
        if (!entry) return null;
        return { id: entry.id, revision: entry.revision, value: cloneState(entry.value) };
      },
      async getRevision(scope, collection, recId) {
        return records.get(recKey(scope, collection, recId))?.revision ?? null;
      },
      async getMany(scope, collection, ids) {
        const out = [];
        for (const recId of ids) {
          const entry = records.get(recKey(scope, collection, recId));
          if (entry) {
            out.push({ id: entry.id, revision: entry.revision, value: cloneState(entry.value) });
          }
        }
        return out;
      },
      async list(scope, collection, query) {
        const cursor = query.cursor ?? '';
        const matched = [];
        for (const entry of records.values()) {
          if (
            matchScope(entry.scope, scope) &&
            entry.collection === collection &&
            entry.id > cursor
          ) {
            matched.push({
              id: entry.id,
              revision: entry.revision,
              value: cloneState(entry.value),
            });
          }
        }
        matched.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
        const items = matched.slice(0, query.limit);
        return matched.length > query.limit && items.length > 0
          ? { items, nextCursor: items.at(-1).id }
          : { items };
      },
      async listByPrefix(scope, collection, prefix, limit) {
        const matched = [];
        for (const entry of records.values()) {
          if (
            matchScope(entry.scope, scope) &&
            entry.collection === collection &&
            entry.id.startsWith(prefix)
          ) {
            matched.push({
              id: entry.id,
              revision: entry.revision,
              value: cloneState(entry.value),
            });
          }
        }
        matched.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
        return matched.slice(0, limit);
      },
      async eventInboxTargets(scope, query) {
        const cursor = query.cursor ?? '';
        const targets = new Map();
        for (const entry of records.values()) {
          if (!matchScope(entry.scope, scope) || entry.collection !== 'event_inbox') continue;
          if (entry.value?.tag !== 'do' || !entry.value?.target) continue;
          const tKey = JSON.stringify([entry.value.target.type, entry.value.target.id]);
          if (tKey > cursor) targets.set(tKey, entry.value.target);
        }
        const sorted = [...targets.entries()]
          .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
          .map(([key, target]) => ({ key, target: cloneState(target) }));
        const items = sorted.slice(0, query.limit);
        return sorted.length > query.limit && items.length > 0
          ? { items, nextCursor: items.at(-1).key }
          : { items };
      },
      async eventInboxPage(scope, query) {
        const cursor = query.cursor ? JSON.parse(query.cursor) : ['', ''];
        const wantTarget = JSON.stringify([query.target.type, query.target.id]);
        const matched = [];
        for (const entry of records.values()) {
          if (!matchScope(entry.scope, scope) || entry.collection !== 'event_inbox') continue;
          const v = entry.value;
          if (!v?.target || JSON.stringify([v.target.type, v.target.id]) !== wantTarget) continue;
          if (query.actionOnly && v.tag !== 'do') continue;
          if (query.through && v.enqueuedAt > query.through) continue;
          if (v.enqueuedAt < cursor[0] || (v.enqueuedAt === cursor[0] && entry.id <= cursor[1])) {
            continue;
          }
          matched.push({
            id: entry.id,
            revision: entry.revision,
            value: {
              eventId: v.eventId,
              target: cloneState(query.target),
              ...(v.group ? { group: cloneState(v.group) } : {}),
              tag: v.tag,
              enqueuedAt: v.enqueuedAt,
            },
          });
        }
        matched.sort((a, b) =>
          a.value.enqueuedAt !== b.value.enqueuedAt
            ? a.value.enqueuedAt < b.value.enqueuedAt
              ? -1
              : 1
            : a.id < b.id
              ? -1
              : a.id > b.id
                ? 1
                : 0,
        );
        const items = matched.slice(0, query.limit);
        const last = items.at(-1);
        return matched.length > query.limit && last
          ? { items, nextCursor: JSON.stringify([last.value.enqueuedAt, last.id]) }
          : { items };
      },
      async eventDeliveryPage(scope, query) {
        const cursor = query.cursor ?? '';
        const wantTarget = query.target
          ? JSON.stringify([query.target.type, query.target.id])
          : undefined;
        const matched = [];
        for (const entry of records.values()) {
          if (!matchScope(entry.scope, scope) || entry.collection !== 'event_delivery_queue') {
            continue;
          }
          if (entry.id <= cursor) continue;
          const v = entry.value;
          if (query.state && v.state !== query.state) continue;
          if (
            wantTarget &&
            JSON.stringify([v.delivery.target.type, v.delivery.target.id]) !== wantTarget
          ) {
            continue;
          }
          if (
            query.eventId &&
            (!Array.isArray(v.eventIds) || !v.eventIds.includes(query.eventId))
          ) {
            continue;
          }
          matched.push({
            id: entry.id,
            target: cloneState(v.delivery.target),
            state: v.state,
          });
        }
        matched.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
        const items = matched.slice(0, query.limit);
        return matched.length > query.limit && items.length > 0
          ? { items, nextCursor: items.at(-1).id }
          : { items };
      },
      async eventOutstanding(scope, eventId) {
        let hasQueued = false;
        for (const entry of records.values()) {
          if (!matchScope(entry.scope, scope) || entry.collection !== 'event_delivery_queue') {
            continue;
          }
          if (Array.isArray(entry.value?.eventIds) && entry.value.eventIds.includes(eventId)) {
            if (entry.value.state === 'pending') return 'pending';
            hasQueued = true;
          }
        }
        if (hasQueued) return 'queued';
        for (const entry of records.values()) {
          if (!matchScope(entry.scope, scope) || entry.collection !== 'event_inbox') continue;
          if (entry.value?.eventId === eventId) return 'queued';
        }
        return null;
      },
      async readHistory(context, query) {
        return {
          backendId: id,
          conversationId: query.conversationId,
          agentId: context.scope.agentId,
        };
      },
    },

    accounts: {
      async currentGuestId(tenantId) {
        const entry = entities.guest_space.get(entityMapKey({ tenantId }, tenantId));
        return entry ? entry.state.accountId : 'local-user';
      },
      async find(username) {
        for (const entry of entities.account.values()) {
          if (entry.state.username === username) return cloneState(entry.state);
        }
        return null;
      },
      async findExternal(provider, subject) {
        for (const entry of entities.account.values()) {
          if (
            entry.state.externalProvider === provider &&
            entry.state.externalSubject === subject
          ) {
            return cloneState(entry.state);
          }
        }
        return null;
      },
      async get(tenantId, accountId) {
        const entry = entities.account.get(
          entityMapKey({ tenantId, accountId }, [tenantId, accountId]),
        );
        return entry ? cloneState(entry.state) : null;
      },
      async list() {
        return [...entities.account.values()]
          .map((e) => cloneState(e.state))
          .sort((a, b) =>
            a.createdAt !== b.createdAt
              ? a.createdAt < b.createdAt
                ? -1
                : 1
              : a.accountId < b.accountId
                ? -1
                : 1,
          );
      },
      async displayName(tenantId, accountId) {
        const entry = entities.account_profile.get(
          entityMapKey({ tenantId, accountId }, [tenantId, accountId]),
        );
        return entry ? entry.state.displayName : null;
      },
      async avatarDataUrl(tenantId, accountId) {
        const entry = entities.account_avatar.get(
          entityMapKey({ tenantId, accountId }, [tenantId, accountId]),
        );
        return entry ? entry.state.dataUrl : null;
      },
      async session(tokenHash, now) {
        for (const entry of entities.account_session.values()) {
          if (entry.state.tokenHash === tokenHash && entry.state.expiresAt > now) {
            return reader.accounts.get(entry.state.tenantId, entry.state.accountId);
          }
        }
        return null;
      },
      async hasLocalData() {
        return Boolean(options.hasLocalData);
      },
    },

    planning: {
      async getGoal(scope, goalId) {
        const entry = entities.goal.get(entityMapKey(scope, goalId));
        return entry ? toGoalRecord(entry.state) : null;
      },
      async getGoalBySession(scope, goalSessionId) {
        for (const entry of entities.goal.values()) {
          if (matchScope(entry.scope, scope) && entry.state.goalSessionId === goalSessionId) {
            return toGoalRecord(entry.state);
          }
        }
        return null;
      },
      async getGoalByOperation(scope, owner, operationId) {
        const goalId = createHash('sha256')
          .update(
            JSON.stringify([[scope.tenantId, scope.accountId, scope.agentId], owner, operationId]),
          )
          .digest('hex');
        return reader.planning.getGoal(scope, goalId);
      },
      async listGoals(scope, query) {
        const states = query.filter?.states ?? 'all';
        const items = [];
        for (const entry of entities.goal.values()) {
          if (!matchScope(entry.scope, scope)) continue;
          if (
            query.visibleToPrincipal !== undefined &&
            entry.state.ownerPrincipalId !== query.visibleToPrincipal
          )
            continue;
          if (states !== 'all' && !states.includes(entry.state.state)) continue;
          if (query.cursor && entry.state.goalId <= query.cursor) continue;
          items.push(toGoalRecord(entry.state));
        }
        items.sort((a, b) => (a.goalId < b.goalId ? -1 : 1));
        const page = items.slice(0, query.limit);
        return items.length > query.limit
          ? { items: page, nextCursor: page.at(-1).goalId }
          : { items: page };
      },
      async getGoalSession(scope, goalId) {
        const entry = entities.goal_session.get(entityMapKey(scope, goalId));
        if (!entry) return null;
        return {
          goalSessionId: entry.state.goalSessionId,
          goalId: entry.state.goalId,
          planVersion: entry.state.planVersion,
          checkpointVersion: entry.state.checkpointVersion,
          ...(entry.state.currentRoundId === null
            ? {}
            : { currentRoundId: entry.state.currentRoundId }),
          pendingEventIds: [...entry.state.pendingEventIds],
          state: entry.state.state,
        };
      },
      async countGoalsByOwner(scope, ownerPrincipalId) {
        let count = 0;
        for (const entry of entities.goal.values()) {
          if (matchScope(entry.scope, scope) && entry.state.ownerPrincipalId === ownerPrincipalId) {
            count++;
          }
        }
        return count;
      },
      async hasAnyGoal(scope) {
        for (const entry of entities.goal.values()) {
          if (matchScope(entry.scope, scope)) return true;
        }
        return false;
      },
      async getTask(scope, taskId) {
        const entry = entities.task.get(entityMapKey(scope, taskId));
        return entry ? toTaskRecord(scope, entry.state) : null;
      },
      async listGoalTasksAll(scope, goalId) {
        const out = [];
        for (const entry of entities.task.values()) {
          if (matchScope(entry.scope, scope) && entry.state.goalId === goalId) {
            out.push(toTaskRecord(scope, entry.state));
          }
        }
        return out;
      },
      async getConfirmationReceipt(scope, confirmationId, principalId) {
        const entry = entities.task_confirmation.get(entityMapKey(scope, confirmationId));
        if (!entry || entry.state.principalId !== principalId) return null;
        return cloneState(entry.state.receipt);
      },
      async getConfirmationById(scope, confirmationId) {
        const entry = entities.task_confirmation.get(entityMapKey(scope, confirmationId));
        return entry ? cloneState(entry.state.receipt) : null;
      },
      async pendingConfirmations(scope, principalId) {
        const out = [];
        for (const entry of entities.task_confirmation.values()) {
          if (
            matchScope(entry.scope, scope) &&
            entry.state.principalId === principalId &&
            !entry.state.delivered
          ) {
            out.push(cloneState(entry.state.receipt));
          }
        }
        return out;
      },
      async countProgressSince(scope, subject, since) {
        let count = 0;
        for (const entry of entities.goal_progress.values()) {
          if (
            matchScope(entry.scope, scope) &&
            entry.state.subjectType === subject.type &&
            entry.state.subjectId === subject.id &&
            entry.state.recordedAt >= since
          ) {
            count++;
          }
        }
        return count;
      },
      async getProgressByOperation(scope, operationId) {
        for (const entry of entities.goal_progress.values()) {
          if (matchScope(entry.scope, scope) && entry.state.operationId === operationId) {
            return toProgressRecord(entry.state);
          }
        }
        return null;
      },
      async listProgress(scope, subject, query) {
        const rows = [];
        for (const entry of entities.goal_progress.values()) {
          if (
            matchScope(entry.scope, scope) &&
            entry.state.subjectType === subject.type &&
            entry.state.subjectId === subject.id
          ) {
            rows.push(entry.state);
          }
        }
        rows.sort((a, b) => b.seq - a.seq);
        return { items: rows.slice(0, query.limit).map(toProgressRecord) };
      },
    },

    memory: {
      async getDocument(scope, memoryId) {
        const entry = entities.memory_document.get(entityMapKey(scope, memoryId));
        return entry ? toMemoryDocument(entry.state) : null;
      },
      async getChunks(scope, memoryId) {
        const rows = [];
        for (const entry of entities.memory_chunk.values()) {
          if (matchScope(entry.scope, scope) && entry.state.memoryId === memoryId) {
            rows.push(entry.state);
          }
        }
        rows.sort((a, b) => (a.orderIndex ?? 0) - (b.orderIndex ?? 0));
        return rows.map((r) => cloneState(r.chunk));
      },
      async graphEnabled(scope, defaultEnabled) {
        const entry = entities.memory_graph_setting.get(entityMapKey(scope, 'graph_enabled'));
        return entry ? Boolean(entry.state.enabled) : defaultEnabled;
      },
      async getOperation(scope, principalId, operationId) {
        const entry = entities.memory_operation.get(
          entityMapKey(scope, [principalId, operationId]),
        );
        return entry
          ? { requestHash: entry.state.requestHash, receipt: cloneState(entry.state.receipt) }
          : null;
      },
      async getJob(scope, jobId) {
        const entry = entities.memory_job.get(entityMapKey(scope, jobId));
        return entry ? toMemoryJobRow(entry.scope, entry.state) : null;
      },
      async findJobByTuple(scope, memoryId, revision, kind, profile) {
        for (const entry of entities.memory_job.values()) {
          if (
            matchScope(entry.scope, scope) &&
            entry.state.memoryId === memoryId &&
            entry.state.revision === revision &&
            entry.state.kind === kind &&
            entry.state.profile === profile
          ) {
            return toMemoryJobRow(entry.scope, entry.state);
          }
        }
        return null;
      },
      async listActiveDocumentsNeedingProfile(kind, profile) {
        const out = [];
        for (const entry of entities.memory_document.values()) {
          if (entry.state.status !== 'active') continue;
          const currentProfile =
            kind === 'vector' ? entry.state.vectorProfile : entry.state.graphProfile;
          if (currentProfile === profile) continue;
          out.push({
            scope: { ...entry.scope },
            memoryId: entry.state.memoryId,
            revision: entry.state.revision,
            graphNotRequested:
              entry.state.graphReason === 'not_requested' ||
              entry.state.graphReason === 'configured_off',
            context: cloneState(entry.state.context),
          });
        }
        return out;
      },
      async listActiveJobsForDocument(scope, memoryId, kind) {
        const out = [];
        for (const entry of entities.memory_job.values()) {
          if (
            matchScope(entry.scope, scope) &&
            entry.state.memoryId === memoryId &&
            (kind === undefined || entry.state.kind === kind) &&
            (entry.state.state === 'pending' || entry.state.state === 'processing')
          ) {
            out.push(toMemoryJobRow(entry.scope, entry.state));
          }
        }
        return out;
      },
      async findNextClaimableJob(kind, profile, graphDefaultEnabled = true, excludedAccounts = []) {
        const candidates = [];
        for (const entry of entities.memory_job.values()) {
          if (
            entry.state.state !== 'pending' ||
            entry.state.kind !== kind ||
            entry.state.profile !== profile
          ) {
            continue;
          }
          if (
            excludedAccounts.some(
              (ex) =>
                ex.tenantId === entry.scope.tenantId && ex.accountId === entry.scope.accountId,
            )
          ) {
            continue;
          }
          const doc = await reader.memory.getDocument(entry.scope, entry.state.memoryId);
          if (
            !doc ||
            doc.status !== 'active' ||
            doc.revision !== entry.state.revision ||
            doc.index[kind].indexVersion !== profile
          ) {
            continue;
          }
          if (
            kind === 'graph' &&
            !(await reader.memory.graphEnabled(entry.scope, graphDefaultEnabled))
          ) {
            continue;
          }
          candidates.push(toMemoryJobRow(entry.scope, entry.state));
        }
        candidates.sort((a, b) =>
          a.createdAt !== b.createdAt
            ? a.createdAt < b.createdAt
              ? -1
              : 1
            : a.jobId < b.jobId
              ? -1
              : 1,
        );
        return candidates[0] ?? null;
      },
      async listProcessingJobs() {
        const out = [];
        for (const entry of entities.memory_job.values()) {
          if (entry.state.state === 'processing') {
            out.push(toMemoryJobRow(entry.scope, entry.state));
          }
        }
        return out;
      },
      async listFailedGraphJobs(scope, profile) {
        const out = [];
        for (const entry of entities.memory_job.values()) {
          if (
            matchScope(entry.scope, scope) &&
            entry.state.kind === 'graph' &&
            entry.state.profile === profile &&
            (entry.state.state === 'failed' || entry.state.state === 'skipped')
          ) {
            out.push(toMemoryJobRow(entry.scope, entry.state));
          }
        }
        return out;
      },
      async memoryLinks(scope, profile) {
        const entityLinks = [];
        const factLinks = [];
        for (const entry of entities.memory_link.values()) {
          if (!matchScope(entry.scope, scope) || entry.state.profile !== profile) continue;
          if (entry.state.linkType === 'entity') {
            entityLinks.push({
              leftKey: entry.state.leftKey,
              rightKey: entry.state.rightKey,
              verdict: entry.state.verdict,
            });
          } else {
            factLinks.push({
              effectFact: entry.state.effectFact,
              causeFact: entry.state.causeFact,
              verdict: entry.state.verdict,
            });
          }
        }
        return { entities: entityLinks, facts: factLinks };
      },
      async getRecentMessage(scope, sourceKind, connectionId, conversationId, sourceMessageId) {
        for (const entry of entities.recent_message.values()) {
          if (
            matchScope(entry.scope, scope) &&
            entry.state.sourceKind === sourceKind &&
            entry.state.connectionId === connectionId &&
            entry.state.conversationId === conversationId &&
            entry.state.sourceMessageId === sourceMessageId
          ) {
            return toRecentMessageRow(entry.scope, entry.state);
          }
        }
        return null;
      },
      async findOpenRecentWindow(scope, sourceKind, connectionId, conversationId, threadKey) {
        for (const entry of entities.recent_window.values()) {
          if (
            matchScope(entry.scope, scope) &&
            entry.state.sourceKind === sourceKind &&
            entry.state.connectionId === connectionId &&
            entry.state.conversationId === conversationId &&
            entry.state.threadKey === threadKey &&
            entry.state.state === 'open'
          ) {
            return toRecentWindowRow(entry.scope, entry.state);
          }
        }
        return null;
      },
      async getRecentWindow(scope, windowId) {
        const entry = entities.recent_window.get(entityMapKey(scope, windowId));
        return entry ? toRecentWindowRow(entry.scope, entry.state) : null;
      },
      async getRecentWindowStats(scope, windowId) {
        let messages = 0;
        let characters = 0;
        for (const entry of entities.recent_message.values()) {
          if (matchScope(entry.scope, scope) && entry.state.windowId === windowId) {
            messages++;
            characters += entry.state.body.length;
          }
        }
        return { messages, characters };
      },
      async listDueOpenRecentWindows(scope, conversations, idleBefore, openedBefore) {
        const out = [];
        for (const entry of entities.recent_window.values()) {
          if (!matchScope(entry.scope, scope) || entry.state.state !== 'open') continue;
          const allowed = conversations.some(
            (c) =>
              c.sourceKind === entry.state.sourceKind &&
              c.connectionId === entry.state.connectionId &&
              c.conversationId === entry.state.conversationId,
          );
          if (!allowed) continue;
          if (entry.state.lastReceivedAt <= idleBefore || entry.state.openedAt <= openedBefore) {
            out.push(toRecentWindowRow(entry.scope, entry.state));
          }
        }
        return out;
      },
      async findClaimableRecentWindow(scope, conversations, now) {
        const candidates = [];
        for (const entry of entities.recent_window.values()) {
          if (!matchScope(entry.scope, scope)) continue;
          const allowed = conversations.some(
            (c) =>
              c.sourceKind === entry.state.sourceKind &&
              c.connectionId === entry.state.connectionId &&
              c.conversationId === entry.state.conversationId,
          );
          if (!allowed) continue;
          const claimable =
            entry.state.state === 'sealed' ||
            (entry.state.state === 'processing' &&
              entry.state.leaseUntil !== null &&
              entry.state.leaseUntil <= now);
          if (!claimable) continue;
          const msgs = await reader.memory.listRecentWindowMessages(scope, entry.state.windowId);
          if (msgs.some((m) => m.expiresAt > now)) {
            candidates.push(toRecentWindowRow(entry.scope, entry.state));
          }
        }
        candidates.sort((a, b) => {
          const sa = a.sealedAt ?? Number.MAX_SAFE_INTEGER;
          const sb = b.sealedAt ?? Number.MAX_SAFE_INTEGER;
          return sa !== sb ? sa - sb : a.windowId < b.windowId ? -1 : 1;
        });
        return candidates[0] ?? null;
      },
      async listRecentWindowMessages(scope, windowId) {
        const out = [];
        for (const entry of entities.recent_message.values()) {
          if (matchScope(entry.scope, scope) && entry.state.windowId === windowId) {
            out.push(toRecentMessageRow(entry.scope, entry.state));
          }
        }
        out.sort((a, b) => (a.sentAt !== b.sentAt ? a.sentAt - b.sentAt : a.id - b.id));
        return out;
      },
      async listExpiredRecentMessageIds(now, limit) {
        const expired = [];
        for (const entry of entities.recent_message.values()) {
          if (entry.state.expiresAt <= now) {
            expired.push({
              scope: { ...entry.scope },
              id: entry.state.id,
              windowId: entry.state.windowId ?? '',
              expiresAt: entry.state.expiresAt,
            });
          }
        }
        expired.sort((a, b) =>
          a.expiresAt !== b.expiresAt ? a.expiresAt - b.expiresAt : a.id - b.id,
        );
        return expired.slice(0, limit).map(({ scope, id: msgId, windowId }) => ({
          scope,
          id: msgId,
          windowId,
        }));
      },
      async getRecentJsonlImportByHash(scope, importKeyHash) {
        for (const entry of entities.recent_jsonl_import.values()) {
          if (matchScope(entry.scope, scope) && entry.state.importKeyHash === importKeyHash) {
            return { scope: { ...entry.scope }, ...cloneState(entry.state) };
          }
        }
        return null;
      },
      async getRecentJsonlImportById(scope, importId) {
        const entry = entities.recent_jsonl_import.get(entityMapKey(scope, importId));
        return entry ? { scope: { ...entry.scope }, ...cloneState(entry.state) } : null;
      },
    },

    stats: {
      async getUsageObservation(scope, obsId) {
        const entry = entities.model_usage.get(entityMapKey(scope, obsId));
        return entry ? cloneState(entry.state) : null;
      },
      async getPromptCapture(context, captureId, expiryCutoff) {
        const entry = entities.prompt_capture.get(entityMapKey(context.scope, captureId));
        if (
          !entry ||
          entry.state.principalId !== context.principalId ||
          entry.state.capturedAt < expiryCutoff
        ) {
          return null;
        }
        return {
          id: entry.state.id,
          observationId: entry.state.observationId,
          source: entry.state.source,
          capturedAt: entry.state.capturedAt,
          sections: cloneState(entry.state.sections),
          body: new Uint8Array(entry.__blobs.body),
        };
      },
      async getPromptCaptureEnabledAt(context) {
        const entry = entities.prompt_capture_setting.get(
          entityMapKey(context.scope, context.principalId),
        );
        return entry ? entry.state.enabledAt : null;
      },
      async listPromptCaptureEvictionIds(scope, maxTotalBytes, maxEntries) {
        const rows = [];
        for (const entry of entities.prompt_capture.values()) {
          if (!matchScope(entry.scope, scope)) continue;
          rows.push({
            id: entry.state.id,
            capturedAt: entry.state.capturedAt,
            bytes: entry.__blobs?.body?.byteLength ?? 0,
          });
        }
        rows.sort((a, b) =>
          a.capturedAt !== b.capturedAt
            ? b.capturedAt < a.capturedAt
              ? -1
              : 1
            : b.id < a.id
              ? -1
              : 1,
        );
        const evict = [];
        let runningBytes = 0;
        for (let i = 0; i < rows.length; i++) {
          runningBytes += rows[i].bytes;
          if (runningBytes > maxTotalBytes || i + 1 > maxEntries) {
            evict.push(rows[i].id);
          }
        }
        return evict;
      },
      async listPromptCaptureMetadata(scope, expiryCutoff) {
        const rows = [];
        for (const entry of entities.prompt_capture.values()) {
          if (!matchScope(entry.scope, scope)) continue;
          if (entry.state.capturedAt < expiryCutoff) continue;
          rows.push({
            id: entry.state.id,
            capturedAt: entry.state.capturedAt,
            bytes: entry.__blobs?.body?.byteLength ?? 0,
          });
        }
        rows.sort((a, b) =>
          a.capturedAt !== b.capturedAt
            ? b.capturedAt < a.capturedAt
              ? -1
              : 1
            : b.id < a.id
              ? -1
              : 1,
        );
        return rows;
      },
    },
  };

  const writer = {
    async apply(batch, applyOptions) {
      if (options.applyDelayMs) await sleep(options.applyDelayMs);
      if (options.onApply) await options.onApply(batch, applyOptions);
      applyOne(batch, applyOptions);
    },
    async applyBatch(batches, applyOptions) {
      if (options.applyDelayMs) await sleep(options.applyDelayMs);
      for (const batch of batches) {
        if (options.onApply) await options.onApply(batch, applyOptions);
        applyOne(batch, applyOptions);
      }
    },
  };

  return {
    id,
    format: 'mock',
    formatVersion: 2,
    capabilities: { supportsBatchApply: true },
    reader,
    writer,
    records,
    entities,
    appliedBatches,
    snapshot() {
      const entitySnapshots = {};
      for (const [type, map] of Object.entries(entities)) {
        entitySnapshots[type] = toCanonical(map);
      }
      return {
        records: toCanonical(records),
        entities: entitySnapshots,
      };
    },
    async health() {
      return { ok: !closed };
    },
    async close() {
      closed = true;
    },
  };
}

function createManagerPair(options = {}) {
  const primary = createInMemoryBackend('primary', options.primaryOptions);
  const peer = createInMemoryBackend('peer', {
    applyDelayMs: 5,
    ...options.peerOptions,
  });

  const layout = {
    configRevision: 1,
    primaryStorageId: 'primary',
    instances: [
      {
        id: 'primary',
        format: 'mock',
        formatVersion: 2,
        state: 'active',
        updatedAt: '2026-12-05T00:00:00.000Z',
      },
      {
        id: 'peer',
        format: 'mock',
        formatVersion: 2,
        state: 'active',
        updatedAt: '2026-12-05T00:00:00.000Z',
      },
    ],
  };

  const topology = new TopologyCoordinator(layout);
  topology.registerBackend(primary);
  topology.registerBackend(peer);

  let clockMs = options.startMs ?? Date.parse('2026-12-05T04:00:00.000Z');
  const manager = new StorageManager({
    topology,
    now: () => {
      clockMs += 1000;
      return new Date(clockMs).toISOString();
    },
    nowMs: options.nowMs ?? (() => clockMs),
  });

  return { manager, primary, peer, topology, advanceMs: (delta) => (clockMs += delta) };
}

describe('TransactionRecorder, DomainCommandPlanners, and StorageManager (E3)', () => {
  describe('TransactionRecorder', () => {
    it('runs pure read tx with zero write locks and delegates readHistory to Primary', async () => {
      const { manager, primary, peer } = createManagerPair();

      // Seed one record
      await manager.transaction(ctxA, async (tx) => {
        await tx.put('docs', { id: 'd1', expectedRevision: null, value: { title: 'hello' } });
      });

      let lockCalls = 0;
      const origRunExclusive = manager.locks.runExclusive.bind(manager.locks);
      manager.locks.runExclusive = async (streamKey, fn) => {
        lockCalls++;
        return origRunExclusive(streamKey, fn);
      };

      const readResult = await manager.transaction(ctxA, async (tx) => {
        const doc = await tx.get('docs', 'd1');
        assert.equal(await tx.canReuse('docs', 'd1', 1), true);
        const projected = await tx.getItem('docs', 'd1', (v, k) => v[k], 'title');
        assert.equal(projected.value, 'hello');
        return doc;
      });
      assert.deepEqual(readResult, { id: 'd1', revision: 1, value: { title: 'hello' } });
      assert.equal(lockCalls, 0, 'pure read transaction must acquire zero write locks');

      const history = await manager.readHistory(ctxA, { conversationId: 'conv-1', limit: 10 });
      assert.deepEqual(history, {
        backendId: 'primary',
        conversationId: 'conv-1',
        agentId: 'agent-a',
      });

      await manager.flushPeers();
      assert.deepEqual(primary.snapshot(), peer.snapshot());
      await manager.close();
    });

    it('provides WriteBuffer RYW inside tx, drops buffer on throw, and enforces OCC conflicts', async () => {
      const { manager, primary, peer } = createManagerPair();

      // WriteBuffer RYW: put -> get -> getItem -> getMany -> list -> put -> appendOutbox -> delete
      await manager.transaction(ctxA, async (tx) => {
        await tx.put('docs', { id: 'a', expectedRevision: null, value: { n: 1, tag: 'v1' } });
        assert.deepEqual((await tx.get('docs', 'a')).value, { n: 1, tag: 'v1' });
        assert.equal(await tx.canReuse('docs', 'a', 1), true);
        assert.equal((await tx.getItem('docs', 'a', (v, k) => v[k], 'tag')).value, 'v1');

        await tx.put('docs', { id: 'a', expectedRevision: 1, value: { n: 2, tag: 'v2' } });
        await tx.put('docs', { id: 'b', expectedRevision: null, value: { n: 10 } });
        const many = await tx.getMany('docs', ['a', 'b', 'missing']);
        assert.equal(many.length, 2);
        assert.equal(many[0].revision, 2);
        assert.deepEqual(many[0].value, { n: 2, tag: 'v2' });

        const page = await tx.list('docs', { limit: 10 });
        assert.deepEqual(
          page.items.map((i) => i.id),
          ['a', 'b'],
        );

        await tx.delete('docs', 'b');
        assert.equal(await tx.get('docs', 'b'), null);

        await tx.appendOutbox({ id: 'out-1', destination: 'webhook', payload: { ok: true } });
        assert.deepEqual((await tx.get('outbox', 'out-1')).value, {
          destination: 'webhook',
          payload: { ok: true },
        });
      });

      assert.equal(primary.entities.outbox.size, 1);

      // Callback throw drops WriteBuffer with zero DB or cache side effects
      await assert.rejects(
        () =>
          manager.transaction(ctxA, async (tx) => {
            await tx.put('docs', { id: 'a', expectedRevision: 2, value: { n: 999 } });
            throw new Error('boom_abort');
          }),
        /boom_abort/,
      );
      const afterAbort = await manager.transaction(ctxA, (tx) => tx.get('docs', 'a'));
      assert.equal(afterAbort.revision, 2);
      assert.deepEqual(afterAbort.value, { n: 2, tag: 'v2' });

      // Concurrent OCC conflict: Tx1 reads rev 2, pauses; Tx2 updates to rev 3; Tx1 fails on commit
      let releaseTx1;
      let tx1ReadDone;
      const tx1Gate = new Promise((r) => {
        releaseTx1 = r;
      });
      const tx1Ready = new Promise((r) => {
        tx1ReadDone = r;
      });

      const tx1Promise = manager.transaction(
        ctxA,
        async (tx) => {
          const rec = await tx.get('docs', 'a');
          tx1ReadDone();
          await tx1Gate;
          await tx.put('docs', { id: 'a', expectedRevision: rec.revision, value: { n: 100 } });
        },
        { isolation: 'occ' },
      );

      await tx1Ready;
      await manager.transaction(
        ctxA,
        async (tx) => {
          const rec = await tx.get('docs', 'a');
          await tx.put('docs', { id: 'a', expectedRevision: rec.revision, value: { n: 3 } });
        },
        { isolation: 'occ' },
      );

      releaseTx1();
      await assert.rejects(
        () => tx1Promise,
        (err) => err instanceof ApplicationError && err.code === 'conflict',
      );

      const finalDoc = await manager.transaction(ctxA, (tx) => tx.get('docs', 'a'));
      assert.equal(finalDoc.revision, 3);
      assert.deepEqual(finalDoc.value, { n: 3 });

      await manager.flushPeers();
      assert.deepEqual(primary.snapshot(), peer.snapshot());
      await manager.close();
    });

    it('supports pessimistic track (getForUpdate) serializing concurrent RMW without conflicts', async () => {
      const { manager, primary, peer } = createManagerPair();

      await manager.transaction(ctxA, async (tx) => {
        await tx.put('counters', { id: 'c1', expectedRevision: null, value: { count: 0 } });
      });

      // Launch 5 concurrent pessimistic increments via getForUpdate
      await Promise.all(
        Array.from({ length: 5 }, () =>
          manager.transaction(ctxA, async (tx) => {
            const current = await tx.getForUpdate('counters', 'c1');
            await sleep(5);
            await tx.put('counters', {
              id: 'c1',
              expectedRevision: current.revision,
              value: { count: current.value.count + 1 },
            });
          }),
        ),
      );

      const finalCounter = await manager.transaction(ctxA, (tx) => tx.get('counters', 'c1'));
      assert.equal(finalCounter.revision, 6);
      assert.deepEqual(finalCounter.value, { count: 5 });

      await manager.flushPeers();
      assert.deepEqual(primary.snapshot(), peer.snapshot());
      await manager.close();
    });

    it('rejects cross-stream writes fail-closed, allows cross-domain reads + single-domain writes, and supports accountTransaction', async () => {
      const { manager, primary, peer } = createManagerPair();

      // Seed an event record in `events` stream and a shared account record in `shared` stream
      await manager.transaction(
        ctxA,
        async (tx) => {
          await tx.put('events', { id: 'ev-1', expectedRevision: null, value: { kind: 'ping' } });
        },
        { stream: 'events' },
      );
      await manager.accountTransaction(accountCtx, async (tx) => {
        await tx.put('agent_directory_v1', {
          id: 'directory',
          expectedRevision: null,
          value: { agents: ['agent-a'] },
        });
      });

      // Cross-stream write (`events` + `main` in one tx) MUST fail closed
      await assert.rejects(
        () =>
          manager.transaction(
            ctxA,
            async (tx) => {
              await tx.put('events', { id: 'ev-2', expectedRevision: null, value: { kind: 'x' } });
              await tx.put('docs', { id: 'd-2', expectedRevision: null, value: { kind: 'y' } });
            },
            { stream: 'events' },
          ),
        (err) =>
          err instanceof ApplicationError &&
          err.code === 'invalid_request' &&
          err.message === 'cross_stream_write_unsupported',
      );
      assert.equal(await manager.transaction(ctxA, (tx) => tx.get('events', 'ev-2')), null);

      // Cross-domain READ (`events`) + single-domain WRITE (`main`) MUST succeed!
      await manager.transaction(ctxA, async (tx) => {
        const ev = await tx.get('events', 'ev-1');
        assert.deepEqual(ev.value, { kind: 'ping' });
        await tx.put('docs', {
          id: 'summary',
          expectedRevision: null,
          value: { fromEvent: ev.id },
        });
      });

      const summary = await manager.transaction(ctxA, (tx) => tx.get('docs', 'summary'));
      assert.deepEqual(summary.value, { fromEvent: 'ev-1' });

      await manager.flushPeers();
      assert.deepEqual(primary.snapshot(), peer.snapshot());
      await manager.close();
    });
  });

  describe('Domain Planner 1: accounts', () => {
    it('replicates create, claimGuest, setDisplayName(expected), setAvatar, sessions, and changePassword identically to Peer', async () => {
      const { manager, primary, peer } = createManagerPair();

      assert.equal(await manager.accounts.currentGuestId('local'), 'local-user');

      // Registration claimGuest rolls guest ID to `guest-<uuid>`
      const claimed = await manager.accounts.claimGuest(
        {
          tenantId: 'local',
          accountId: 'ignored-new-id',
          username: 'alice@example.com',
          passwordHash: 'hash-1',
          createdAt: '2026-12-05T00:00:00.000Z',
        },
        { tenantId: 'local', accountId: 'local-user' },
        true,
      );
      assert.equal(claimed.accountId, 'local-user');
      const nextGuest = await manager.accounts.currentGuestId('local');
      assert.match(nextGuest, /^guest-/);

      // Duplicate username create returns false
      assert.equal(
        await manager.accounts.create({
          tenantId: 'local',
          accountId: 'other-id',
          username: 'alice@example.com',
          passwordHash: 'hash-x',
          createdAt: '2026-12-05T00:00:00.000Z',
        }),
        false,
      );

      // Create second account + setDisplayName(expected) CAS + setAvatar
      assert.equal(
        await manager.accounts.create({
          tenantId: 'local',
          accountId: 'acct-bob',
          username: 'bob@example.com',
          passwordHash: 'bob-hash-1',
          createdAt: '2026-12-05T00:00:01.000Z',
        }),
        true,
      );
      await manager.accounts.setDisplayName('local', 'acct-bob', 'Bob');
      await manager.accounts.setDisplayName('local', 'acct-bob', 'WrongReplace', 'NotBob');
      assert.equal(await manager.accounts.displayName('local', 'acct-bob'), 'Bob');
      await manager.accounts.setDisplayName('local', 'acct-bob', 'Bobby', 'Bob');
      assert.equal(await manager.accounts.displayName('local', 'acct-bob'), 'Bobby');
      await manager.accounts.setAvatar('local', 'acct-bob', 'data:image/png;base64,AAAA');
      assert.equal(
        await manager.accounts.avatarDataUrl('local', 'acct-bob'),
        'data:image/png;base64,AAAA',
      );

      // Session creation + changePassword revokes old session & installs new session
      assert.equal(
        await manager.accounts.createSession(
          {
            tokenHash: 'tok-old',
            tenantId: 'local',
            accountId: 'acct-bob',
            expiresAt: '2026-12-06T00:00:00.000Z',
          },
          '2026-12-05T01:00:00.000Z',
          'bob-hash-1',
        ),
        true,
      );
      assert.equal(
        (await manager.accounts.session('tok-old', '2026-12-05T02:00:00.000Z'))?.accountId,
        'acct-bob',
      );

      assert.equal(
        await manager.accounts.changePassword({
          expectedPasswordHash: 'bob-hash-1',
          passwordHash: 'bob-hash-2',
          session: {
            tokenHash: 'tok-new',
            tenantId: 'local',
            accountId: 'acct-bob',
            expiresAt: '2026-12-07T00:00:00.000Z',
          },
          now: '2026-12-05T02:00:00.000Z',
        }),
        true,
      );
      assert.equal(await manager.accounts.session('tok-old', '2026-12-05T02:00:00.000Z'), null);
      assert.equal(
        (await manager.accounts.session('tok-new', '2026-12-05T02:00:00.000Z'))?.accountId,
        'acct-bob',
      );

      // Non-registration claimGuest transfers acct-bob (and its displayName) onto current guest space
      const transferred = await manager.accounts.claimGuest(
        {
          tenantId: 'local',
          accountId: 'acct-bob',
          username: 'bob@example.com',
          passwordHash: 'bob-hash-2',
          createdAt: '2026-12-05T00:00:01.000Z',
        },
        { tenantId: 'local', accountId: nextGuest },
        false,
      );
      assert.equal(transferred.accountId, nextGuest);
      assert.equal(await manager.accounts.displayName('local', nextGuest), 'Bobby');
      assert.equal(await manager.accounts.get('local', 'acct-bob'), null);

      await manager.flushPeers();
      assert.deepEqual(primary.snapshot(), peer.snapshot());
      await manager.close();
    });
  });

  describe('Domain Planner 2: planning (goals, tasks, goalProgress)', () => {
    it('handles goals.createFirst dedupe, StringListEdit & generation bump, tasks DAG cycle rejection & cascading delete, and goalProgress quota + monotonic seq', async () => {
      const { manager, primary, peer } = createManagerPair();

      const versionsBefore = manager.goals.versions(scopeA, 'user-1');

      // goals.createFirst dedupe + second distinct createFirst returns null
      const firstGoal = await manager.goals.createFirst(scopeA, {
        operationId: 'op-first',
        ownerPrincipalId: 'user-1',
        title: 'Ship StorageManager',
        description: 'Build clean-room multi-write facade',
        kind: 'deliverable',
        homeConversationId: 'conv-1',
        doneWhen: ['Tests pass'],
        rules: ['No 2PC'],
      });
      assert.ok(firstGoal);
      const retryFirst = await manager.goals.createFirst(scopeA, {
        operationId: 'op-first',
        ownerPrincipalId: 'user-1',
        title: 'Ignored retry',
        description: 'Ignored',
        kind: 'deliverable',
        homeConversationId: 'conv-1',
      });
      assert.equal(retryFirst.goalId, firstGoal.goalId);
      const blockedSecond = await manager.goals.createFirst(scopeA, {
        operationId: 'op-second',
        ownerPrincipalId: 'user-1',
        title: 'Should be null',
        description: 'Already has goal',
        kind: 'deliverable',
        homeConversationId: 'conv-1',
      });
      assert.equal(blockedSecond, null);

      const versionsAfterGoal = manager.goals.versions(scopeA, 'user-1');
      assert.notEqual(versionsAfterGoal.goalsVersion, versionsBefore.goalsVersion);

      // goals.update: StringListEdit + semantic generation bump vs status-only update
      const badEdit = await manager.goals.update(scopeA, {
        goalId: firstGoal.goalId,
        expectedRevision: 1,
        patch: { doneWhen: { remove: [99] } },
      });
      assert.deepEqual(badEdit, { status: 'invalid_item_number' });

      const semanticUpdate = await manager.goals.update(scopeA, {
        goalId: firstGoal.goalId,
        expectedRevision: 1,
        patch: {
          doneWhen: { append: ['Peer identical'] },
          rules: { replace: [{ number: 1, text: 'Zero 2PC' }] },
        },
      });
      assert.equal(semanticUpdate.status, 'updated');
      assert.equal(semanticUpdate.goal.revision, 2);
      assert.equal(semanticUpdate.goal.generation, 2);
      assert.deepEqual(semanticUpdate.goal.doneWhen, ['Tests pass', 'Peer identical']);
      assert.deepEqual(semanticUpdate.goal.rules, ['Zero 2PC']);

      // Status-only update does NOT bump generation
      const pauseUpdate = await manager.goals.update(scopeA, {
        goalId: firstGoal.goalId,
        expectedRevision: 2,
        patch: { state: 'paused' },
      });
      assert.equal(pauseUpdate.status, 'updated');
      assert.equal(pauseUpdate.goal.revision, 3);
      assert.equal(pauseUpdate.goal.generation, 2);

      // Tasks: create T1 -> T2(dependsOn T1) -> T3(dependsOn T2); reject cycle T1 -> T3!
      const t1Res = await manager.tasks.create(scopeA, {
        owner: { goalId: firstGoal.goalId },
        title: 'Task 1',
        description: 'Foundation',
      });
      assert.equal(t1Res.status, 'created');
      const t2Res = await manager.tasks.create(scopeA, {
        owner: { goalId: firstGoal.goalId },
        title: 'Task 2',
        description: 'Depends on T1',
        dependsOn: [t1Res.task.taskId],
      });
      assert.equal(t2Res.status, 'created');
      assert.deepEqual(t2Res.task.blockedBy, [t1Res.task.taskId]);

      const t3Res = await manager.tasks.create(scopeA, {
        owner: { goalId: firstGoal.goalId },
        title: 'Task 3',
        description: 'Depends on T2',
        dependsOn: [t2Res.task.taskId],
      });
      assert.equal(t3Res.status, 'created');

      // Cycle detection: making T1 depend on T3 must fail with invalid_dependency
      const cycleRes = await manager.tasks.update(scopeA, {
        taskId: t1Res.task.taskId,
        expectedRevision: 1,
        patch: { dependsOn: [t3Res.task.taskId] },
      });
      assert.deepEqual(cycleRes, { status: 'invalid_dependency' });

      // Confirmation round-trip on T3
      const askConfirm = await manager.tasks.update(scopeA, {
        taskId: t3Res.task.taskId,
        expectedRevision: 1,
        patch: {
          confirmation: {
            kind: 'approval',
            summary: 'Approve T3?',
          },
        },
      });
      assert.equal(askConfirm.status, 'updated');
      assert.equal(askConfirm.task.state, 'awaiting_confirmation');
      const confirmReply = await manager.tasks.respondConfirmation(scopeA, {
        taskId: t3Res.task.taskId,
        expectedRevision: askConfirm.task.revision,
        confirmationId: askConfirm.task.confirmation.confirmationId,
        principalId: 'user-1',
        decision: 'approve',
        feedback: 'LGTM',
      });
      assert.equal(confirmReply.status, 'saved');
      await manager.tasks.markConfirmationDelivered(scopeA, confirmReply.receipt.confirmationId);

      // Delete T1: cascades removal from T2.dependsOn and bumps T2.revision to 2!
      const delRes = await manager.tasks.delete(scopeA, {
        taskId: t1Res.task.taskId,
        expectedRevision: 1,
        includeDependents: true,
      });
      assert.equal(delRes.status, 'deleted');
      assert.deepEqual(delRes.dependents, [
        { taskId: t2Res.task.taskId, dependsOn: [t1Res.task.taskId] },
      ]);
      const t2After = await manager.tasks.get(scopeA, t2Res.task.taskId);
      assert.deepEqual(t2After.dependsOn, []);
      assert.equal(t2After.revision, 2);

      // goalProgress.append: dedupe + quota + monotonic seq
      const p1 = await manager.goalProgress.append(
        scopeA,
        {
          subject: { type: 'goal', id: firstGoal.goalId },
          operationId: 'prog-1',
          summary: 'Step 1 done',
          content: 'Details 1',
          actor: { type: 'agent', id: 'agent-a' },
        },
        { since: '2026-01-01T00:00:00.000Z', limit: 2 },
      );
      assert.equal(p1.status, 'created');
      assert.equal(p1.used, 1);

      const p1Dup = await manager.goalProgress.append(
        scopeA,
        {
          subject: { type: 'goal', id: firstGoal.goalId },
          operationId: 'prog-1',
          summary: 'Step 1 done',
          content: 'Details 1',
          actor: { type: 'agent', id: 'agent-a' },
        },
        { since: '2026-01-01T00:00:00.000Z', limit: 2 },
      );
      assert.equal(p1Dup.status, 'duplicate');
      assert.equal(p1Dup.progress.progressId, p1.progress.progressId);

      const p2 = await manager.goalProgress.append(
        scopeA,
        {
          subject: { type: 'goal', id: firstGoal.goalId },
          operationId: 'prog-2',
          summary: 'Step 2 done',
          content: 'Details 2',
          actor: { type: 'agent', id: 'agent-a' },
        },
        { since: '2026-01-01T00:00:00.000Z', limit: 2 },
      );
      assert.equal(p2.status, 'created');
      assert.equal(p2.used, 2);

      const p3Quota = await manager.goalProgress.append(
        scopeA,
        {
          subject: { type: 'goal', id: firstGoal.goalId },
          operationId: 'prog-3',
          summary: 'Over quota',
          content: 'Should reject',
          actor: { type: 'agent', id: 'agent-a' },
        },
        { since: '2026-01-01T00:00:00.000Z', limit: 2 },
      );
      assert.deepEqual(p3Quota, { status: 'quota_exceeded', used: 2 });

      await manager.flushPeers();
      assert.deepEqual(primary.snapshot(), peer.snapshot());

      // Verify explicit monotonic seq values match identically on Primary and Peer
      const primarySeqs = [...primary.entities.goal_progress.values()]
        .map((e) => e.state.seq)
        .sort((a, b) => a - b);
      const peerSeqs = [...peer.entities.goal_progress.values()]
        .map((e) => e.state.seq)
        .sort((a, b) => a - b);
      assert.deepEqual(primarySeqs, [1, 2]);
      assert.deepEqual(peerSeqs, [1, 2]);

      await manager.close();
    });
  });

  describe('Domain Planner 3: memory (documents, recent, recentJsonl)', () => {
    it('replicates documents upsert/claimJob/completeJob/remove, recent ingest/claim/finish/prune, and recentJsonl importBatch identically to Peer', async () => {
      const { manager, primary, peer } = createManagerPair();

      // 1. memory.documents: upsert v1 -> upsert v2 (superseding chunks & jobs) -> concurrent claimJob -> completeJob (vector + graph blob)
      const r1 = await manager.memory.documents.upsert(ctxA, {
        memoryId: 'mem-1',
        operationId: 'mem-op-1',
        expectedRevision: null,
        requestHash: 'req-1',
        contentHash: 'content-1',
        document: { title: 'Note 1', content: 'Initial text' },
        chunks: [
          {
            chunkId: 'c1',
            content: 'Initial text',
            sourceSpan: { start: 0, end: 12 },
            headingPath: ['Note 1'],
            searchTitle: 'note 1',
            searchText: 'initial text',
          },
        ],
        keywordVersion: 'kw-1',
        vectorProfile: 'vec-v1',
        graphProfile: 'graph-v1',
        graphNotRequested: false,
      });
      assert.equal(r1.revision, 1);

      // Idempotent operation retry
      const r1Retry = await manager.memory.documents.upsert(ctxA, {
        memoryId: 'mem-1',
        operationId: 'mem-op-1',
        expectedRevision: null,
        requestHash: 'req-1',
        contentHash: 'content-1',
        document: { title: 'Note 1', content: 'Initial text' },
        chunks: [],
        keywordVersion: 'kw-1',
        vectorProfile: 'vec-v1',
        graphProfile: 'graph-v1',
        graphNotRequested: false,
      });
      assert.equal(r1Retry.revision, 1);

      // Upsert revision 2 replaces chunks & supersedes old jobs
      const r2 = await manager.memory.documents.upsert(ctxA, {
        memoryId: 'mem-1',
        operationId: 'mem-op-2',
        expectedRevision: 1,
        requestHash: 'req-2',
        contentHash: 'content-2',
        document: { title: 'Note 1 updated', content: 'Updated text' },
        chunks: [
          {
            chunkId: 'c2',
            content: 'Updated text',
            sourceSpan: { start: 0, end: 12 },
            headingPath: ['Note 1 updated'],
            searchTitle: 'note 1 updated',
            searchText: 'updated text',
          },
        ],
        keywordVersion: 'kw-1',
        vectorProfile: 'vec-v1',
        graphProfile: 'graph-v1',
        graphNotRequested: false,
      });
      assert.equal(r2.revision, 2);
      assert.deepEqual(
        (await manager.memory.documents.chunks(scopeA, 'mem-1')).map((c) => c.chunkId),
        ['c2'],
      );

      // Concurrent claimJob prevents double-claim!
      const [claim1, claim2] = await Promise.all([
        manager.memory.documents.claimJob('vector', 'vec-v1'),
        manager.memory.documents.claimJob('vector', 'vec-v1'),
      ]);
      const claimedVector = claim1 ?? claim2;
      assert.ok(claimedVector);
      assert.equal(
        Boolean(claim1) && Boolean(claim2),
        false,
        'concurrent claimJob must not double-claim',
      );

      assert.equal(
        await manager.memory.documents.completeJob(claimedVector, {
          vectors: [{ chunkId: 'c2', vector: [0.25, 0.75] }],
        }),
        true,
      );

      // Graph job: failJob -> retryFailedGraph -> claim -> recoverJobs -> claim -> completeJob with Float32Array vector blob
      const claimedGraph0 = await manager.memory.documents.claimJob('graph', 'graph-v1');
      assert.ok(claimedGraph0);
      assert.equal(
        await manager.memory.documents.failJob(claimedGraph0, 'transient_llm_err'),
        true,
      );
      assert.equal(await manager.memory.documents.retryFailedGraph(scopeA, 'graph-v1'), 1);

      const claimedGraphStuck = await manager.memory.documents.claimJob('graph', 'graph-v1');
      assert.ok(claimedGraphStuck);
      await manager.memory.documents.recoverJobs();

      const claimedGraph = await manager.memory.documents.claimJob('graph', 'graph-v1');
      assert.ok(claimedGraph);
      assert.equal(
        await manager.memory.documents.completeJob(claimedGraph, {
          graph: [
            {
              factId: 'f1',
              chunkId: 'c2',
              statement: 'Updated text',
              predicate: 'states',
              subject: {
                key: 'actor:alice',
                name: 'Alice',
                type: 'ACTOR',
                subtype: 'person',
                identity: 'strong',
              },
              polarity: 'affirmed',
              status: 'active',
              causes: [],
              quotes: [{ start: 0, end: 12, text: 'Updated text' }],
              vector: [1.0, 2.0, 3.0, 4.0],
            },
          ],
        }),
        true,
      );

      await manager.memory.documents.recordMemoryLinks(scopeA, 'graph-v1', {
        entities: [{ leftKey: 'actor:alice', rightKey: 'actor:bob', verdict: 'different' }],
        facts: [{ effectFact: 'f2', causeFact: 'f1', verdict: 'causal' }],
      });
      const links = await manager.memory.documents.memoryLinks(scopeA, 'graph-v1');
      assert.equal(links.entities.length, 1);
      assert.equal(links.facts.length, 1);

      // 2. memory.recent: ingest (freezing monotonic id + searchText) + claim + finish + prune(now, limit)
      const baseMs = Date.parse('2026-12-05T00:00:00.000Z');
      const conv = { sourceKind: 'chat', connectionId: 'conn-1', conversationId: 'conv-1' };
      const ingestReceipts = await manager.memory.recent.ingest(
        scopeA,
        {
          conversation: conv,
          messages: [
            {
              op: 'upsert',
              messageId: 'm1',
              sourceRevision: 1,
              sentAt: new Date(baseMs).toISOString(),
              text: 'hello world',
              searchText: 'hello world',
            },
            {
              op: 'upsert',
              messageId: 'm2',
              sourceRevision: 1,
              sentAt: new Date(baseMs + 1000).toISOString(),
              text: 'second message',
              searchText: 'second message',
            },
            {
              op: 'upsert',
              messageId: 'm3',
              sourceRevision: 1,
              sentAt: new Date(baseMs + 2000).toISOString(),
              text: 'third message',
              searchText: 'third message',
            },
          ],
        },
        baseMs + 5000,
      );
      assert.deepEqual(
        ingestReceipts.map((r) => r.status),
        ['applied', 'applied', 'applied'],
      );

      // Verify searchText was frozen inside recent_message entity state
      const recentEntries = [...primary.entities.recent_message.values()].sort(
        (a, b) => a.state.id - b.state.id,
      );
      assert.deepEqual(
        recentEntries.map((e) => [e.state.id, e.state.searchText]),
        [
          [1, 'hello world'],
          [2, 'second message'],
          [3, 'third message'],
        ],
      );

      // Claim after IDLE_MS seals open window & leases it
      const claimWin = await manager.memory.recent.claim(
        scopeA,
        { conversations: [conv] },
        baseMs + 10 * 60_000,
      );
      assert.ok(claimWin);
      assert.equal(claimWin.messages.length, 3);
      await manager.memory.recent.finish(
        scopeA,
        {
          windowId: claimWin.windowId,
          revision: claimWin.revision,
          claimToken: claimWin.claimToken,
          outcome: 'processed',
        },
        baseMs + 10 * 60_000 + 1000,
      );

      // Prune with limit=2 after 48h TTL expires all 3 -> MUST delete exact same 2 IDs on Primary & Peer!
      const prunedCount = await manager.memory.recent.prune(baseMs + 49 * 3600_000, 2);
      assert.equal(prunedCount, 2);

      // 3. memory.recentJsonl: importBatch freezing rowId + searchText + idempotent retry + partial remove
      const j1 = await manager.memory.recentJsonl.importBatch(
        scopeB,
        {
          importKey: 'file:///logs/session-1.jsonl',
          format: 'codex',
          startLine: 1,
          nextLine: 3,
          hash: 'h-1',
          skippedRecords: 0,
          chunks: [
            { line: 1, part: 0, text: 'line one', role: 'user', searchText: 'line one' },
            { line: 2, part: 0, text: 'line two', role: 'assistant', searchText: 'line two' },
          ],
        },
        baseMs + 10_000,
      );
      assert.equal(j1.addedChunks, 2);

      // Idempotent retry returns same receipt without allocating new rowIds
      const j1Retry = await manager.memory.recentJsonl.importBatch(
        scopeB,
        {
          importKey: 'file:///logs/session-1.jsonl',
          format: 'codex',
          startLine: 1,
          nextLine: 3,
          hash: 'h-1',
          skippedRecords: 0,
          chunks: [
            { line: 1, part: 0, text: 'line one', role: 'user', searchText: 'line one' },
            { line: 2, part: 0, text: 'line two', role: 'assistant', searchText: 'line two' },
          ],
        },
        baseMs + 10_000,
      );
      assert.deepEqual(j1Retry, j1);

      const jsonlChunks = [...primary.entities.recent_jsonl_chunk.values()].sort(
        (a, b) => a.state.rowId - b.state.rowId,
      );
      assert.deepEqual(
        jsonlChunks.map((e) => [e.state.rowId, e.state.searchText]),
        [
          [1, 'line one'],
          [2, 'line two'],
        ],
      );

      // Partial chunk removal followed by full import soft-delete
      assert.equal(await manager.memory.recentJsonl.remove(scopeB, j1.id, [`${j1.id}:1:0`]), true);
      assert.equal(primary.entities.recent_jsonl_chunk.size, 1);
      assert.equal(await manager.memory.recentJsonl.remove(scopeB, j1.id), true);
      assert.equal(primary.entities.recent_jsonl_chunk.size, 0);

      await manager.flushPeers();
      assert.deepEqual(primary.snapshot(), peer.snapshot());
      await manager.close();
    });
  });

  describe('Domain Planner 4: stats (usage & prompts)', () => {
    it('enforces monotonic sequence guard, deterministic cutoff deletion, gzip prompt capture, and replicates identically to Peer', async () => {
      const { manager, primary, peer, advanceMs } = createManagerPair();

      // Seed an old usage observation (2 years ago) that should be evicted when the 24h cleanup runs
      await manager.stats.usage.upsert(ctxA, {
        id: 'obs-old',
        occurredAt: '2024-01-01T00:00:00.000Z',
        sequence: 1,
        scenario: 'conversation',
        sessionId: 'sess-old',
        title: 'Old Run',
      });
      assert.ok(await primary.reader.stats.getUsageObservation(scopeA, 'obs-old'));

      // Advance clock by 25h so the next upsert emits deterministic `before(occurredAt, cutoff)` deletion
      advanceMs(25 * 3600_000);

      // Upsert current observation with sequence=1 -> sequence=2 -> stale sequence=1 (ignored) -> mismatched scenario (ignored)
      await manager.stats.usage.upsert(ctxA, {
        id: 'run:1',
        occurredAt: '2026-12-06T03:00:00.000Z',
        sequence: 1,
        scenario: 'conversation',
        sessionId: 'sess-1',
        title: 'Chat',
        model: 'gpt-5',
        provider: 'openai',
        usage: { inputTokens: 100, outputTokens: 50 },
      });
      assert.equal(await primary.reader.stats.getUsageObservation(scopeA, 'obs-old'), null);
      await manager.stats.usage.upsert(ctxA, {
        id: 'run:1',
        occurredAt: '2026-12-06T03:00:05.000Z',
        sequence: 2,
        scenario: 'conversation',
        sessionId: 'sess-1',
        title: 'Chat',
        usage: { inputTokens: 200, outputTokens: 120 },
      });
      // Stale sequence (<= 2) MUST be ignored
      await manager.stats.usage.upsert(ctxA, {
        id: 'run:1',
        occurredAt: '2026-12-06T03:00:00.000Z',
        sequence: 1,
        scenario: 'conversation',
        sessionId: 'sess-1',
        title: 'Chat',
        usage: { inputTokens: 9999, outputTokens: 9999 },
      });
      // Mismatched sessionId MUST be ignored
      await manager.stats.usage.upsert(ctxA, {
        id: 'run:1',
        occurredAt: '2026-12-06T03:00:10.000Z',
        sequence: 3,
        scenario: 'conversation',
        sessionId: 'sess-WRONG',
        title: 'Chat',
        usage: { inputTokens: 8888, outputTokens: 8888 },
      });

      const obs = await primary.reader.stats.getUsageObservation(scopeA, 'run:1');
      assert.equal(obs.sequence, 2);
      assert.equal(obs.model, 'gpt-5');
      assert.equal(obs.inputTokens, 200);
      assert.equal(obs.outputTokens, 120);

      // recordCall writes to `model-call-receipts` record collection
      await manager.stats.usage.recordCall(ctxA, 'run:1', {
        id: 'call-1',
        capturedAt: '2026-12-06T03:59:00.000Z',
        model: 'gpt-5',
        provider: 'openai',
      });

      // PromptCapture: disabled by default -> record is no-op -> enable -> record -> prompt round-trip!
      assert.equal((await manager.stats.prompts.settings(ctxA)).enabled, false);
      await manager.stats.prompts.record(
        ctxA,
        'run:1',
        'provider_request',
        () => ({ system: 'should not save' }),
        '2026-12-06T05:01:00.000Z',
        'cap-ignored',
      );
      await assert.rejects(
        () => manager.stats.prompts.prompt(ctxA, 'cap-ignored'),
        (err) => err instanceof ApplicationError && err.code === 'not_found',
      );

      assert.equal((await manager.stats.prompts.settings(ctxA, true)).enabled, true);
      await manager.stats.prompts.record(
        ctxA,
        'run:1',
        'provider_request',
        () => ({ system: 'You are helpful.', user: 'Hello!' }),
        '2026-12-06T05:05:00.000Z',
        'cap-1',
      );

      const loadedPrompt = await manager.stats.prompts.prompt(ctxA, 'cap-1');
      assert.equal(loadedPrompt.id, 'cap-1');
      assert.deepEqual(loadedPrompt.content, {
        system: 'You are helpful.',
        user: 'Hello!',
      });

      await manager.flushPeers();
      assert.deepEqual(primary.snapshot(), peer.snapshot());
      await manager.close();
    });
  });

  describe('StorageManager lifecycle: switchPrimary & close', () => {
    it('switches primary to former Peer, clears RecordCache & resets MonotonicIdAllocator, and replicates new writes back to former Primary', async () => {
      const { manager, primary, peer } = createManagerPair();

      // Write across records + planning + goalProgress on original Primary
      await manager.transaction(ctxA, async (tx) => {
        await tx.put('docs', {
          id: 'k1',
          expectedRevision: null,
          value: { phase: 'before-switch' },
        });
      });
      const goal = await manager.goals.create(scopeA, {
        ownerPrincipalId: 'user-1',
        title: 'Switch Goal',
        description: 'Verify switchPrimary',
        kind: 'deliverable',
        homeConversationId: 'conv-1',
      });
      await manager.goalProgress.append(scopeA, {
        subject: { type: 'goal', id: goal.goalId },
        operationId: 'before-switch-1',
        summary: 'P1',
        content: 'C1',
        actor: { type: 'agent', id: 'agent-a' },
      });

      assert.ok(manager.cacheStats().entries >= 1);
      assert.equal(manager.monotonicIds.peek('goal_progress'), 1);

      // Switch primary to `peer`
      const switchResult = await manager.switchPrimary('peer', { timeoutMs: 2000 });
      assert.equal(switchResult.switched, true);
      assert.equal(switchResult.primaryStorageId, 'peer');

      // RecordCache cleared and MonotonicIdAllocator reset cleanly!
      assert.equal(manager.cacheStats().entries, 0);
      assert.equal(manager.monotonicIds.peek('goal_progress'), undefined);

      // Reads now go to `peer`
      const historyAfter = await manager.readHistory(ctxA, { conversationId: 'conv-1', limit: 5 });
      assert.equal(historyAfter.backendId, 'peer');

      // New writes go to `peer` (re-seeding monotonicId to 2!) and replicate async to former Primary (`primary`)!
      await manager.transaction(ctxA, async (tx) => {
        const existing = await tx.get('docs', 'k1');
        assert.deepEqual(existing.value, { phase: 'before-switch' });
        await tx.put('docs', {
          id: 'k1',
          expectedRevision: existing.revision,
          value: { phase: 'after-switch' },
        });
      });
      const p2 = await manager.goalProgress.append(scopeA, {
        subject: { type: 'goal', id: goal.goalId },
        operationId: 'after-switch-2',
        summary: 'P2',
        content: 'C2',
        actor: { type: 'agent', id: 'agent-a' },
      });
      assert.equal(p2.status, 'created');
      assert.equal(manager.monotonicIds.peek('goal_progress'), 2);

      const flushAfter = await manager.flushPeers({ timeoutMs: 2000 });
      assert.equal(flushAfter.ok, true);
      assert.deepEqual(primary.snapshot(), peer.snapshot());

      // Close drains cleanly and rejects subsequent writes with StorageClosedError
      const closeResult = await manager.close();
      assert.equal(closeResult.ok, true);

      await assert.rejects(
        () =>
          manager.transaction(ctxA, async (tx) => {
            await tx.put('docs', { id: 'after-close', expectedRevision: null, value: {} });
          }),
        (err) => err instanceof StorageClosedError,
      );
    });
  });

  describe('Wave 1 Codex review regression tests', () => {
    it('handles parallel getForUpdate on same stream without deadlock and rejects cross-stream without lock leak', async () => {
      const { manager } = createManagerPair();

      await manager.transaction(ctxA, async (tx) => {
        await tx.put('docs', { id: 'a', expectedRevision: null, value: { n: 1 } });
        await tx.put('docs', { id: 'b', expectedRevision: null, value: { n: 2 } });
      });

      // Parallel getForUpdate on the SAME stream shares one lock acquisition (zero deadlock).
      const sum = await manager.transaction(ctxA, async (tx) => {
        const [a, b] = await Promise.all([
          tx.getForUpdate('docs', 'a'),
          tx.getForUpdate('docs', 'b'),
        ]);
        await tx.put('docs', {
          id: 'a',
          expectedRevision: a.revision,
          value: { n: a.value.n + b.value.n },
        });
        return a.value.n + b.value.n;
      });
      assert.equal(sum, 3);
      assert.equal(manager.locks.activeCount, 0);

      // Parallel getForUpdate across DIFFERENT streams while stream 1 lock is contended:
      // must reject cross_stream_write_unsupported and release stream 1 lock once acquisition resolves!
      let releaseBlocker;
      const blockerGate = new Promise((resolve) => {
        releaseBlocker = resolve;
      });
      const mainKey = agentStreamKey(scopeA, 'main');
      const blocker = manager.locks.runExclusive(mainKey, async () => {
        await blockerGate;
      });

      await assert.rejects(
        () =>
          manager.transaction(ctxA, async (tx) => {
            await Promise.all([tx.getForUpdate('docs', 'a'), tx.getForUpdate('events', 'ev-1')]);
          }),
        (err) =>
          err instanceof ApplicationError && err.message === 'cross_stream_write_unsupported',
      );

      releaseBlocker();
      await blocker;
      // Give the cancelled pending acquisition a tick to observe finished=true and release.
      await sleep(10);
      assert.equal(manager.locks.activeCount, 0, 'aborted getForUpdate must not leak StreamLock');

      // Subsequent write on main stream proceeds without deadlock!
      await manager.transaction(ctxA, async (tx) => {
        const a = await tx.getForUpdate('docs', 'a');
        assert.equal(a.value.n, 3);
      });

      await manager.close();
    });

    it('overlays uncommitted WriteBuffer mutations into eventOutstanding, eventDeliveryPage, eventInboxPage, and eventInboxTargets', async () => {
      const { manager } = createManagerPair();
      const target = { type: 'conversation', id: 'conv-1' };

      // Seed an event_delivery_queue entry and an event_inbox entry.
      await manager.transaction(
        ctxA,
        async (tx) => {
          await tx.put('event_delivery_queue', {
            id: 'del-1',
            expectedRevision: null,
            value: {
              delivery: { target },
              eventIds: ['ev-1'],
              state: 'queued',
            },
          });
          await tx.put('event_inbox', {
            id: 'inb-1',
            expectedRevision: null,
            value: {
              eventId: 'ev-2',
              target,
              tag: 'do',
              enqueuedAt: '2026-12-05T01:00:00.000Z',
            },
          });
        },
        { stream: 'events' },
      );

      // Exact delivery.ts:151 pattern: delete event_delivery_queue row inside tx, then query eventOutstanding!
      await manager.transaction(
        ctxA,
        async (tx) => {
          assert.equal(await tx.eventOutstanding('ev-1'), 'queued');
          await tx.delete('event_delivery_queue', 'del-1');
          assert.equal(
            await tx.eventOutstanding('ev-1'),
            null,
            'eventOutstanding must reflect uncommitted delete in WriteBuffer',
          );
          assert.equal(
            (await tx.eventDeliveryPage({ limit: 10, eventId: 'ev-1' })).items.length,
            0,
          );

          // Put a pending delivery for ev-1 -> eventOutstanding must return pending immediately.
          await tx.put('event_delivery_queue', {
            id: 'del-2',
            expectedRevision: null,
            value: {
              delivery: { target },
              eventIds: ['ev-1'],
              state: 'pending',
            },
          });
          assert.equal(await tx.eventOutstanding('ev-1'), 'pending');

          // Delete the only inbox entry for ev-2 -> eventOutstanding & eventInboxTargets must drop it.
          assert.equal(await tx.eventOutstanding('ev-2'), 'queued');
          assert.equal((await tx.eventInboxTargets({ limit: 10 })).items.length, 1);
          await tx.delete('event_inbox', 'inb-1');
          assert.equal(await tx.eventOutstanding('ev-2'), null);
          assert.equal((await tx.eventInboxPage({ limit: 10, target })).items.length, 0);
          assert.equal((await tx.eventInboxTargets({ limit: 10 })).items.length, 0);
        },
        { stream: 'events' },
      );

      await manager.close();
    });

    it('fills list() pages past uncommitted deletes and records returned Primary rows into ReadSet for OCC', async () => {
      const { manager } = createManagerPair();

      await manager.transaction(ctxA, async (tx) => {
        for (const id of ['a', 'b', 'c', 'd', 'e']) {
          await tx.put('items', { id, expectedRevision: null, value: { id } });
        }
      });

      // 1. Delete 'a' and 'b', put 'b2', then list({ limit: 2 }) -> must fetch next page and return ['b2', 'c'] with nextCursor='c'!
      await manager.transaction(ctxA, async (tx) => {
        await tx.delete('items', 'a');
        await tx.delete('items', 'b');
        await tx.put('items', { id: 'b2', expectedRevision: null, value: { id: 'b2' } });

        const page1 = await tx.list('items', { limit: 2 });
        assert.deepEqual(
          page1.items.map((r) => r.id),
          ['b2', 'c'],
        );
        assert.equal(page1.nextCursor, 'c');

        const page2 = await tx.list('items', { limit: 2, cursor: page1.nextCursor });
        assert.deepEqual(
          page2.items.map((r) => r.id),
          ['d', 'e'],
        );
        assert.equal(page2.nextCursor, undefined);
      });

      // 2. OCC conflict detection: tx1 lists 'c' (recording it in ReadSet), tx2 mutates 'c', tx1 writes 'z' -> must reject revision_conflict!
      let releaseTx1;
      const tx1Listed = new Promise((resolve) => {
        releaseTx1 = resolve;
      });
      let resumeTx1;
      const tx1Gate = new Promise((resolve) => {
        resumeTx1 = resolve;
      });

      const tx1Promise = manager.transaction(
        ctxA,
        async (tx) => {
          const listed = await tx.list('items', { limit: 2 });
          assert.ok(listed.items.some((r) => r.id === 'c'));
          releaseTx1();
          await tx1Gate;
          await tx.put('items', { id: 'z', expectedRevision: null, value: { from: 'tx1' } });
        },
        { isolation: 'occ' },
      );

      await tx1Listed;
      await manager.transaction(
        ctxA,
        async (tx) => {
          const recC = await tx.get('items', 'c');
          await tx.put('items', {
            id: 'c',
            expectedRevision: recC.revision,
            value: { id: 'c', mutatedBy: 'tx2' },
          });
        },
        { isolation: 'occ' },
      );
      resumeTx1();

      await assert.rejects(
        () => tx1Promise,
        (err) => err instanceof ApplicationError && err.message === 'revision_conflict',
      );

      await manager.close();
    });

    it('fences concurrent PA writes during accounts.claimGuest via topology.runPaused', async () => {
      const { manager, primary } = createManagerPair();

      await manager.accounts.create({
        tenantId: 'local',
        accountId: 'acct-email',
        username: 'alice@example.com',
        passwordHash: 'hash-1',
        createdAt: '2026-12-05T00:00:00.000Z',
      });

      let insideHasLocalData;
      const hasLocalDataReached = new Promise((resolve) => {
        insideHasLocalData = resolve;
      });
      let releaseHasLocalData;
      const hasLocalDataGate = new Promise((resolve) => {
        releaseHasLocalData = resolve;
      });

      const origHasLocalData = primary.reader.accounts.hasLocalData;
      primary.reader.accounts.hasLocalData = async (t, a) => {
        insideHasLocalData();
        await hasLocalDataGate;
        return origHasLocalData(t, a);
      };

      const timeline = [];
      const guestId = await manager.accounts.currentGuestId('local');
      const claimPromise = manager.accounts
        .claimGuest(
          {
            tenantId: 'local',
            accountId: 'acct-email',
            username: 'alice@example.com',
            passwordHash: 'hash-1',
            createdAt: '2026-12-05T00:00:00.000Z',
          },
          { tenantId: 'local', accountId: guestId },
          false,
        )
        .then((owner) => {
          timeline.push('claim-done');
          return owner;
        });

      await hasLocalDataReached;

      // Launch a PA write while claimGuest is inside hasLocalData -> MUST wait until claimGuest finishes!
      const paWritePromise = manager
        .transaction(
          {
            scope: { tenantId: 'local', accountId: guestId, agentId: 'agent-a' },
            principalId: 'u1',
          },
          async (tx) => {
            await tx.put('docs', { id: 'race', expectedRevision: null, value: { late: true } });
          },
        )
        .then(() => {
          timeline.push('pa-write-done');
        });

      await sleep(20);
      assert.deepEqual(timeline, [], 'PA write must stay paused while claimGuest is in flight');

      releaseHasLocalData();
      await Promise.all([claimPromise, paWritePromise]);
      assert.deepEqual(timeline, ['claim-done', 'pa-write-done']);

      await manager.close();
    });

    it('prevents double-counting and double window revision bumps under concurrent recentMemory.prune', async () => {
      const { manager, primary } = createManagerPair();
      const t0 = Date.parse('2026-12-05T00:00:00.000Z');
      const conv = { sourceKind: 'chat', connectionId: 'c1', conversationId: 'conv-prune' };

      // Ingest 2 messages: m1 expires earlier, m2 survives in the same window.
      await manager.memory.recent.ingest(
        scopeA,
        {
          conversation: conv,
          messages: [
            {
              op: 'upsert',
              messageId: 'm1',
              sourceRevision: 1,
              sentAt: new Date(t0).toISOString(),
              text: 'old msg',
              searchText: 'old msg',
            },
            {
              op: 'upsert',
              messageId: 'm2',
              sourceRevision: 1,
              sentAt: new Date(t0 + 2 * 60_000).toISOString(),
              text: 'fresh msg',
              searchText: 'fresh msg',
            },
          ],
        },
        t0 + 2 * 60_000,
      );

      const winBefore = await primary.reader.memory.findOpenRecentWindow(
        scopeA,
        'chat',
        'c1',
        'conv-prune',
        '',
      );
      assert.ok(winBefore);
      const revBefore = winBefore.revision;

      // Prune at t0 + 48h + 1m (m1 expired, m2 still alive) concurrently from two callers!
      const pruneNow = t0 + 48 * 60 * 60_000 + 60_000;
      const [c1, c2] = await Promise.all([
        manager.memory.recent.prune(pruneNow, 10),
        manager.memory.recent.prune(pruneNow, 10),
      ]);

      assert.equal(c1 + c2, 1, 'concurrent prune must count deleted row exactly once');
      const winAfter = await primary.reader.memory.getRecentWindow(scopeA, winBefore.windowId);
      assert.equal(
        winAfter.revision,
        revBefore + 1,
        'surviving window revision must bump only once',
      );

      await manager.close();
    });

    it('reuses existing memory jobId on profile rotation A -> B -> A', async () => {
      const { manager, primary } = createManagerPair();

      await manager.memory.documents.upsert(ctxA, {
        memoryId: 'mem-rot',
        operationId: 'op-rot-1',
        expectedRevision: null,
        requestHash: 'rh-rot',
        contentHash: 'ch-rot',
        document: { title: 'Rotate' },
        chunks: [
          {
            chunkId: 'c1',
            content: 'hello',
            sourceSpan: { start: 0, end: 5 },
            headingPath: [],
            searchText: 'hello',
          },
        ],
        keywordVersion: 'kw-1',
        vectorProfile: 'vec-1',
        graphProfile: 'graph-A',
        graphNotRequested: false,
      });

      const jobA1 = await primary.reader.memory.findJobByTuple(
        scopeA,
        'mem-rot',
        1,
        'graph',
        'graph-A',
      );
      assert.ok(jobA1);

      // Rotate graph profile A -> B -> A.
      await manager.memory.documents.configureProfiles({ vector: 'vec-1', graph: 'graph-B' });
      await manager.memory.documents.configureProfiles({ vector: 'vec-1', graph: 'graph-A' });

      const jobA2 = await primary.reader.memory.findJobByTuple(
        scopeA,
        'mem-rot',
        1,
        'graph',
        'graph-A',
      );
      assert.ok(jobA2);
      assert.equal(jobA2.jobId, jobA1.jobId, 'rotating back to graph-A must reuse the same jobId');
      assert.equal(jobA2.state, 'pending');

      const graphAJobs = primary
        .snapshot()
        .entities.memory_job.filter(
          ([, entry]) =>
            entry.state.memoryId === 'mem-rot' &&
            entry.state.kind === 'graph' &&
            entry.state.profile === 'graph-A',
        );
      assert.equal(graphAJobs.length, 1, 'must not create duplicate memory_job rows');

      await manager.close();
    });

    it('tracks stats retention cleanup per streamKey after commit succeeds and enforces receipt expiry/cleanup without listByPrefix', async () => {
      let currentTimeMs = Date.parse('2026-12-05T12:00:00.000Z');
      let failNextPrimaryApply = true;
      const { manager, primary } = createManagerPair({
        nowMs: () => currentTimeMs,
        primaryOptions: {
          async onApply(batch) {
            if (failNextPrimaryApply && batch.streamKey === agentStreamKey(scopeA, 'stats')) {
              failNextPrimaryApply = false;
              throw new Error('transient_primary_fail');
            }
          },
        },
      });

      // Remove listByPrefix on primary reader to verify fallback via records.list works deterministically!
      delete primary.reader.records.listByPrefix;

      // 1. First upsert on scopeA fails -> cleanup timestamp must NOT advance; retry succeeds and emits retention deletes!
      const obs = {
        id: 'obs-1',
        scenario: 'chat',
        sessionId: 's1',
        title: 'Test',
        occurredAt: new Date(currentTimeMs).toISOString(),
        sequence: 1,
        usage: { inputTokens: 10, outputTokens: 5 },
      };
      await assert.rejects(() => manager.stats.usage.upsert(ctxA, obs), /transient_primary_fail/);
      await manager.stats.usage.upsert(ctxA, obs);

      const batchA = primary.appliedBatches.find(
        (b) => b.streamKey === agentStreamKey(scopeA, 'stats'),
      );
      assert.ok(
        batchA.mutations.some((m) => m.op === 'entity.delete' && m.entityType === 'model_usage'),
        'scopeA retry after failed commit must still emit retention cleanup',
      );

      // 2. Upsert on scopeB (different streamKey) at same timestamp must ALSO run retention cleanup!
      await manager.stats.usage.upsert(ctxB, obs);
      const batchB = primary.appliedBatches.find(
        (b) => b.streamKey === agentStreamKey(scopeB, 'stats'),
      );
      assert.ok(
        batchB.mutations.some((m) => m.op === 'entity.delete' && m.entityType === 'model_usage'),
        'scopeB must track retention cleanup independently from scopeA',
      );

      // 3. recordCall rejects already-expired incoming receipt and purges old receipts via records.list fallback.
      const tenDaysAgo = new Date(currentTimeMs - 10 * 86_400_000).toISOString();
      const nowIso = new Date(currentTimeMs).toISOString();
      await manager.stats.usage.recordCall(ctxA, 'obs-1', {
        id: 'call-expired',
        capturedAt: tenDaysAgo,
        model: 'm',
        provider: 'p',
      });
      // Expired incoming receipt must not be inserted.
      const afterExpired = await primary.reader.records.list(scopeA, 'model-call-receipts', {
        limit: 50,
      });
      assert.equal(afterExpired.items.length, 0);

      // Seed a fresh call, advance clock 8 days, record a new call -> old receipt must be deleted!
      await manager.stats.usage.recordCall(ctxA, 'obs-1', {
        id: 'call-1',
        capturedAt: nowIso,
        model: 'm',
        provider: 'p',
      });
      currentTimeMs += 8 * 86_400_000;
      await manager.stats.usage.recordCall(ctxA, 'obs-1', {
        id: 'call-2',
        capturedAt: new Date(currentTimeMs).toISOString(),
        model: 'm',
        provider: 'p',
      });

      const afterCleanup = await primary.reader.records.list(scopeA, 'model-call-receipts', {
        limit: 50,
      });
      assert.equal(afterCleanup.items.length, 1);
      assert.equal(afterCleanup.items[0].value.id, 'call-2');

      await manager.close();
    });

    it('invalidates tasksVersion principal-scoped for goal-owned tasks and scope-wide for conversation-owned tasks', async () => {
      const { manager } = createManagerPair();

      const v0Alice = manager.goals.versions(scopeA, 'alice');
      const v0Bob = manager.goals.versions(scopeA, 'bob');

      // Creating a goal for alice bumps ONLY alice's goalsVersion, NOT bob's!
      const goal = await manager.goals.create(scopeA, {
        ownerPrincipalId: 'alice',
        title: 'Alice Goal',
        description: 'Scoped',
        kind: 'deliverable',
        homeConversationId: 'conv-1',
      });
      const v1Alice = manager.goals.versions(scopeA, 'alice');
      const v1Bob = manager.goals.versions(scopeA, 'bob');
      assert.notEqual(v1Alice.goalsVersion, v0Alice.goalsVersion);
      assert.equal(v1Bob.goalsVersion, v0Bob.goalsVersion);
      assert.equal(v1Bob.tasksVersion, v0Bob.tasksVersion);

      // Creating and deleting a goal-owned task bumps ONLY alice's tasksVersion, NOT bob's!
      const createdGoalTask = await manager.tasks.create(scopeA, {
        owner: { goalId: goal.goalId },
        title: 'Goal task',
        description: 'Only alice',
      });
      assert.equal(createdGoalTask.status, 'created');
      const v2Alice = manager.goals.versions(scopeA, 'alice');
      const v2Bob = manager.goals.versions(scopeA, 'bob');
      assert.notEqual(v2Alice.tasksVersion, v1Alice.tasksVersion);
      assert.equal(v2Bob.tasksVersion, v1Bob.tasksVersion);

      await manager.tasks.delete(scopeA, {
        taskId: createdGoalTask.task.taskId,
        expectedRevision: 1,
      });
      const v3Alice = manager.goals.versions(scopeA, 'alice');
      const v3Bob = manager.goals.versions(scopeA, 'bob');
      assert.notEqual(v3Alice.tasksVersion, v2Alice.tasksVersion);
      assert.equal(v3Bob.tasksVersion, v2Bob.tasksVersion);

      // Creating a conversation-owned task bumps BOTH alice's and bob's tasksVersion!
      await manager.tasks.create(scopeA, {
        owner: { conversationId: 'conv-1' },
        title: 'Chat task',
        description: 'Scope-wide',
      });
      const v4Alice = manager.goals.versions(scopeA, 'alice');
      const v4Bob = manager.goals.versions(scopeA, 'bob');
      assert.notEqual(v4Alice.tasksVersion, v3Alice.tasksVersion);
      assert.notEqual(v4Bob.tasksVersion, v3Bob.tasksVersion);

      await manager.close();
    });

    it('runs main, events, planning, and stats concurrently within the same PA without blocking or false OCC conflicts', async () => {
      const { manager } = createManagerPair();

      let mainEntered;
      let eventsEntered;
      const mainReady = new Promise((resolve) => {
        mainEntered = resolve;
      });
      const eventsReady = new Promise((resolve) => {
        eventsEntered = resolve;
      });
      let releaseBoth;
      const bothReleased = new Promise((resolve) => {
        releaseBoth = resolve;
      });

      const mainTx = manager.transaction(ctxA, async (tx) => {
        // Range read on `main` records `streamWriteVersion(pa:...:main)`.
        await tx.list('docs', { limit: 10 });
        mainEntered();
        await bothReleased;
        await tx.put('docs', { id: 'doc-concurrent', expectedRevision: null, value: { ok: true } });
      });

      const eventsTx = manager.transaction(
        ctxA,
        async (tx) => {
          eventsEntered();
          await bothReleased;
          await tx.put('events', {
            id: 'ev-concurrent',
            expectedRevision: null,
            value: { ok: true },
          });
        },
        { stream: 'events' },
      );

      // Both callbacks MUST enter concurrently before either finishes!
      await Promise.all([mainReady, eventsReady]);

      // Meanwhile, `planning` and `stats` on the SAME PA must commit concurrently without blocking
      // behind `mainTx` or invalidating `mainTx`'s `streamWriteVersion`!
      const goal = await manager.goals.create(scopeA, {
        ownerPrincipalId: 'alice',
        title: 'Concurrent Goal',
        description: 'Planning stream isolated from main',
        kind: 'deliverable',
        homeConversationId: 'conv-1',
      });
      await manager.stats.usage.upsert(ctxA, {
        id: 'usage-concurrent-1',
        scenario: 'chat',
        sessionId: 's-1',
        title: 'Concurrent Usage',
        occurredAt: '2026-12-07T07:00:00.000Z',
        sequence: 1,
        usage: { inputTokens: 10, outputTokens: 20 },
      });

      releaseBoth();
      await Promise.all([mainTx, eventsTx]);

      assert.equal((await manager.readRecordValue(ctxA, 'docs', 'doc-concurrent'))?.ok, true);
      assert.equal((await manager.readRecordValue(ctxA, 'events', 'ev-concurrent'))?.ok, true);
      assert.equal((await manager.goals.get(scopeA, goal.goalId))?.title, 'Concurrent Goal');

      await manager.close();
    });

    it('fails closed with transaction_stream_mismatch when writing an event collection on the main queue or vice versa', async () => {
      const { manager } = createManagerPair();

      await assert.rejects(
        () =>
          manager.transaction(ctxA, async (tx) => {
            await tx.put('events', { id: 'ev-wrong-queue', expectedRevision: null, value: {} });
          }),
        (err) =>
          err instanceof ApplicationError &&
          err.code === 'invalid_request' &&
          /transaction_stream_mismatch/.test(err.message),
      );

      await assert.rejects(
        () =>
          manager.transaction(
            ctxA,
            async (tx) => {
              await tx.put('docs', { id: 'doc-wrong-queue', expectedRevision: null, value: {} });
            },
            { stream: 'events' },
          ),
        (err) =>
          err instanceof ApplicationError &&
          err.code === 'invalid_request' &&
          /transaction_stream_mismatch/.test(err.message),
      );

      await manager.close();
    });

    it('fails fast with nested_stream_lock on nested accountTransaction or nested transaction inside getForUpdate', async () => {
      const { manager } = createManagerPair();

      // Normal accountTransaction commits cleanly without self-rejecting its own lock.
      await manager.accountTransaction(accountCtx, async (tx) => {
        await tx.put('account-docs', { id: 'a1', expectedRevision: null, value: { ok: true } });
      });

      // Nested accountTransaction on the same 'shared' stream fails fast with nested_stream_lock.
      await assert.rejects(
        () =>
          manager.accountTransaction(accountCtx, async () => {
            await manager.accountTransaction(accountCtx, async (innerTx) => {
              await innerTx.put('account-docs', {
                id: 'a2',
                expectedRevision: null,
                value: { bad: true },
              });
            });
          }),
        (err) =>
          err instanceof ApplicationError &&
          err.code === 'internal' &&
          /nested_stream_lock/.test(err.message),
      );

      // Nested transaction committing on the same stream while outer holds tx.getForUpdate fails fast.
      await assert.rejects(
        () =>
          manager.transaction(ctxA, async (tx) => {
            await tx.getForUpdate('docs', 'k1');
            await manager.transaction(
              ctxA,
              async (innerTx) => {
                await innerTx.put('docs', { id: 'k2', expectedRevision: null, value: { v: 1 } });
              },
              { isolation: 'occ' },
            );
          }),
        (err) =>
          err instanceof ApplicationError &&
          err.code === 'internal' &&
          /nested_stream_lock/.test(err.message),
      );

      await manager.close();
    });

    it('validates cross-stream point reads on commit and enforces openStandalone close ownership + getRecordItem eviction fallback', async () => {
      const { manager } = createManagerPair();

      await manager.transaction(ctxA, async (tx) => {
        await tx.put('docs', { id: 'cfg-1', expectedRevision: null, value: { enabled: true } });
      });

      // Events tx reads main 'docs/cfg-1', then concurrent main tx updates 'docs/cfg-1' before events commits -> revision_conflict!
      await assert.rejects(
        () =>
          manager.transaction(
            ctxA,
            async (tx) => {
              const cfg = await tx.get('docs', 'cfg-1');
              assert.equal(cfg?.revision, 1);
              await manager.transaction(ctxA, async (mainTx) => {
                await mainTx.put('docs', {
                  id: 'cfg-1',
                  expectedRevision: 1,
                  value: { enabled: false },
                });
              });
              await tx.put('events', { id: 'ev-cross', expectedRevision: null, value: { ok: 1 } });
            },
            { stream: 'events' },
          ),
        (err) =>
          err instanceof ApplicationError &&
          err.code === 'conflict' &&
          /revision_conflict/.test(err.message),
      );
      await manager.close();

      // openStandalone closeBackendOnClose=false must NOT close backend, and closeBackendOnClose=true closes once!
      let closeCalls = 0;
      const baseBackend = createInMemoryBackend('standalone-close-test');
      const trackedBackend = {
        ...baseBackend,
        async close() {
          closeCalls += 1;
          await baseBackend.close();
        },
      };
      const handleNoClose = await StorageManager.openStandalone({
        backend: trackedBackend,
        closeBackendOnClose: false,
      });
      await handleNoClose.close();
      assert.equal(closeCalls, 0);

      const handleDoClose = await StorageManager.openStandalone({
        backend: trackedBackend,
        closeBackendOnClose: true,
      });
      await handleDoClose.close();
      assert.equal(closeCalls, 1);
    });

    it('StatsPlanner commits recordCall on main stream, replaces expired usage on cleanup tick, and rejects duplicate prompt captureId', async () => {
      let currentMs = Date.parse('2026-12-07T08:00:00.000Z');
      const primary = createInMemoryBackend('stats-b4-p1');
      const topology = new TopologyCoordinator({
        configRevision: 1,
        primaryStorageId: 'stats-b4-p1',
        instances: [
          {
            id: 'stats-b4-p1',
            format: 'memory',
            formatVersion: 1,
            state: 'active',
            updatedAt: new Date(currentMs).toISOString(),
          },
        ],
      });
      topology.registerBackend(primary);
      const manager = new StorageManager({
        topology,
        now: () => new Date(currentMs).toISOString(),
        nowMs: () => currentMs,
      });

      // 1. recordCall commits on main stream (no cross-stream conflict with concurrent main tx).
      await manager.stats.usage.recordCall(ctxA, 'obs-1', {
        id: 'call-1',
        capturedAt: '2026-12-07T08:00:00.000Z',
        model: 'm',
        provider: 'p',
      });
      const lastBatch = primary.appliedBatches.at(-1);
      assert.equal(lastBatch?.streamKey, agentStreamKey(scopeA, 'main'));

      // 2. Duplicate prompt captureId is rejected with conflict on Primary.
      await manager.stats.prompts.settings(ctxA, true);
      await manager.stats.prompts.record(
        ctxA,
        'obs-1',
        'provider_request',
        () => ({ system: 'hello' }),
        '2026-12-07T08:00:00.000Z',
        'dup-cap-1',
      );
      await assert.rejects(
        () =>
          manager.stats.prompts.record(
            ctxA,
            'obs-1',
            'provider_request',
            () => ({ system: 'hello-2' }),
            '2026-12-07T08:00:01.000Z',
            'dup-cap-1',
          ),
        (err) => err instanceof ApplicationError && err.code === 'conflict',
      );

      // 3. Expired usage observation on cleanup tick is replaced cleanly even with same sequence.
      await manager.stats.usage.upsert(ctxA, {
        id: 'obs-exp',
        occurredAt: '2025-01-01T00:00:00.000Z',
        sequence: 5,
        scenario: 'chat',
        sessionId: 's-old',
        title: 'Old',
        usage: { inputTokens: 1, outputTokens: 1 },
      });
      currentMs += 2 * 86_400_000;
      await manager.stats.usage.upsert(ctxA, {
        id: 'obs-exp',
        occurredAt: new Date(currentMs).toISOString(),
        sequence: 1,
        scenario: 'chat',
        sessionId: 's-new',
        title: 'Fresh Replacement',
        usage: { inputTokens: 9, outputTokens: 9 },
      });
      const updatedObs = await primary.reader.stats.getUsageObservation(scopeA, 'obs-exp');
      assert.equal(updatedObs?.title, 'Fresh Replacement');
      assert.equal(updatedObs?.sequence, 1);

      await manager.close();
    });
  });
});
