import { prepareCached } from './stmt-cache.js';
import type { DatabaseSync, SQLInputValue } from 'node:sqlite';
import { ApplicationError } from '@hi-harness/contracts';
import type {
  EntityDeleteMutation,
  EntityKey,
  EntityPutMutation,
  EntityScope,
  LogicalMutation,
  LogicalMutationBatch,
  RecordDeleteMutation,
  RecordPutMutation,
} from '@hi-harness/storage';
import { assertSqlIdentifier } from './schema.js';

export interface SqliteWriteOptions {
  /**
   * When true (Primary path), `record.put` mutations with `expectedRevision !== undefined`
   * enforce optimistic concurrency checks.
   */
  readonly isPrimary?: boolean;
  /** Alias matching `BackendApplyOptions.enforceExpectedRevision`. */
  readonly enforceExpectedRevision?: boolean;
  /** Target records table name (defaults to `'records'`). */
  readonly recordTable?: string;
}

function assertNever(value: never): never {
  throw new Error(`Unhandled logical entityType: ${String(value)}`);
}

const SEQUENCE_HWM_TABLE_DDL = `CREATE TABLE IF NOT EXISTS sequence_high_water_marks (
  table_name TEXT PRIMARY KEY,
  max_seq INTEGER NOT NULL CHECK (max_seq >= 0)
) STRICT`;

function advanceSequenceHighWaterMark(db: DatabaseSync, tableName: string, minSeq: number): void {
  if (!Number.isSafeInteger(minSeq) || minSeq <= 0) return;

  // Durable high-water mark table works even on pre-existing SQLite v2/v1 databases whose
  // `progress` table was created without AUTOINCREMENT (and thus has no `sqlite_sequence` table).
  const hasHwmTable = prepareCached(
    db,
    "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'sequence_high_water_marks'",
  ).get();
  if (!hasHwmTable) {
    db.exec(SEQUENCE_HWM_TABLE_DDL);
  }
  prepareCached(
    db,
    `INSERT INTO sequence_high_water_marks (table_name, max_seq) VALUES (?, ?)
     ON CONFLICT(table_name) DO UPDATE SET max_seq = MAX(max_seq, excluded.max_seq)`,
  ).run(tableName, minSeq);

  // Also keep SQLite's internal sqlite_sequence aligned when present.
  const hasSeqTable = prepareCached(
    db,
    "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'sqlite_sequence'",
  ).get();
  if (!hasSeqTable) return;
  const existing = prepareCached(db, 'SELECT seq FROM sqlite_sequence WHERE name = ?').get(
    tableName,
  );
  if (!existing) {
    prepareCached(db, 'INSERT INTO sqlite_sequence (name, seq) VALUES (?, ?)').run(
      tableName,
      minSeq,
    );
  } else if (Number(existing['seq'] ?? 0) < minSeq) {
    prepareCached(db, 'UPDATE sqlite_sequence SET seq = ? WHERE name = ?').run(minSeq, tableName);
  }
}

function asString(value: unknown, field: string): string {
  if (typeof value !== 'string') {
    throw new TypeError(`Expected string for ${field}, got ${typeof value}`);
  }
  return value;
}

function asNullableString(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  return String(value);
}

function asNumber(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new TypeError(`Expected finite number for ${field}, got ${String(value)}`);
  }
  return value;
}

function asNullableNumber(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  const num = Number(value);
  if (!Number.isFinite(num)) {
    throw new TypeError(`Expected finite number or null, got ${String(value)}`);
  }
  return num;
}

function requireDataScope(scope: EntityScope, context: string): [string, string, string] {
  if (
    typeof scope.tenantId !== 'string' ||
    typeof scope.accountId !== 'string' ||
    typeof scope.agentId !== 'string'
  ) {
    throw new TypeError(`Missing full data scope for ${context}`);
  }
  return [scope.tenantId, scope.accountId, scope.agentId];
}

function requireAccountScope(
  scope: EntityScope,
  state: Readonly<Record<string, unknown>>,
  context: string,
): [string, string] {
  const tenantId = state['tenantId'] ?? scope.tenantId;
  const accountId = state['accountId'] ?? scope.accountId;
  if (typeof tenantId !== 'string' || typeof accountId !== 'string') {
    throw new TypeError(`Missing account scope for ${context}`);
  }
  return [tenantId, accountId];
}

function keyString(key: EntityKey): string {
  if (typeof key === 'string') return key;
  if (key.length === 1) return String(key[0]);
  throw new TypeError(`Expected scalar EntityKey, got tuple of length ${key.length}`);
}

function keyNumber(key: EntityKey): number {
  const raw = typeof key === 'string' ? Number(key) : Number(key[0]);
  if (!Number.isSafeInteger(raw)) {
    throw new TypeError(`Expected integer EntityKey, got ${String(key)}`);
  }
  return raw;
}

function keyPair(key: EntityKey): [string, string] {
  if (!Array.isArray(key) || key.length !== 2) {
    throw new TypeError(`Expected 2-tuple EntityKey, got ${JSON.stringify(key)}`);
  }
  return [String(key[0]), String(key[1])];
}

function buildOptionalScopeWhere(
  scope: EntityScope,
  columns: readonly [string, string, string],
): { readonly sql: string; readonly params: SQLInputValue[] } {
  const clauses: string[] = [];
  const params: SQLInputValue[] = [];
  if (scope.tenantId !== undefined) {
    clauses.push(`${columns[0]}=?`);
    params.push(scope.tenantId);
  }
  if (scope.accountId !== undefined) {
    clauses.push(`${columns[1]}=?`);
    params.push(scope.accountId);
  }
  if (scope.agentId !== undefined) {
    clauses.push(`${columns[2]}=?`);
    params.push(scope.agentId);
  }
  return { sql: clauses.length > 0 ? `${clauses.join(' AND ')} AND ` : '', params };
}

function applyRecordPut(
  db: DatabaseSync,
  table: string,
  m: RecordPutMutation,
  enforceExpectedRevision: boolean,
): void {
  const scopeVals: [string, string, string] = [
    m.scope.tenantId,
    m.scope.accountId,
    m.scope.agentId,
  ];
  if (enforceExpectedRevision && m.expectedRevision !== undefined) {
    const existing = prepareCached(
      db,
      `SELECT revision FROM ${table} WHERE tenant=? AND account=? AND agent=? AND collection=? AND id=?`,
    ).get(...scopeVals, m.collection, m.id);
    const currentRevision = existing ? Number(existing['revision']) : null;
    if (currentRevision !== m.expectedRevision) {
      throw new ApplicationError('conflict', 'revision_conflict');
    }
  }
  prepareCached(
    db,
    `INSERT INTO ${table} (tenant, account, agent, collection, id, revision, value)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(tenant, account, agent, collection, id)
     DO UPDATE SET revision=excluded.revision, value=excluded.value`,
  ).run(...scopeVals, m.collection, m.id, m.revision, JSON.stringify(m.value));
}

function applyRecordDelete(db: DatabaseSync, table: string, m: RecordDeleteMutation): void {
  prepareCached(
    db,
    `DELETE FROM ${table} WHERE tenant=? AND account=? AND agent=? AND collection=? AND id=?`,
  ).run(m.scope.tenantId, m.scope.accountId, m.scope.agentId, m.collection, m.id);
}

function applyEntityPut(
  db: DatabaseSync,
  table: string,
  m: EntityPutMutation,
  enforceExpectedRevision: boolean,
): void {
  const s = m.state;

  switch (m.entityType) {
    case 'outbox': {
      const tenantId = asString(m.scope.tenantId, 'outbox.scope.tenantId');
      const accountId = asString(m.scope.accountId, 'outbox.scope.accountId');
      const agentId = m.scope.agentId ?? '';
      const id = typeof s['id'] === 'string' ? s['id'] : keyString(m.key);
      const revision = s['revision'] === undefined ? 1 : asNumber(s['revision'], 'outbox.revision');
      const value = JSON.stringify({
        destination: s['destination'],
        payload: s['payload'],
      });
      prepareCached(
        db,
        `INSERT INTO ${table} (tenant, account, agent, collection, id, revision, value)
         VALUES (?, ?, ?, 'outbox', ?, ?, ?)
         ON CONFLICT(tenant, account, agent, collection, id)
         DO UPDATE SET revision=excluded.revision, value=excluded.value`,
      ).run(tenantId, accountId, agentId, id, revision, value);
      return;
    }

    case 'account': {
      const [tenantId, accountId] = requireAccountScope(m.scope, s, 'account');
      prepareCached(
        db,
        `INSERT INTO accounts (tenant_id, account_id, username, password_hash, created_at, external_provider, external_subject)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(tenant_id, account_id) DO UPDATE SET
           username=excluded.username,
           password_hash=excluded.password_hash,
           created_at=excluded.created_at,
           external_provider=excluded.external_provider,
           external_subject=excluded.external_subject`,
      ).run(
        tenantId,
        accountId,
        asString(s['username'], 'account.username'),
        asNullableString(s['passwordHash']),
        asString(s['createdAt'], 'account.createdAt'),
        asNullableString(s['externalProvider']),
        asNullableString(s['externalSubject']),
      );
      return;
    }

    case 'account_profile': {
      const [tenantId, accountId] = requireAccountScope(m.scope, s, 'account_profile');
      prepareCached(
        db,
        `INSERT INTO account_profiles (tenant_id, account_id, display_name)
         VALUES (?, ?, ?)
         ON CONFLICT(tenant_id, account_id) DO UPDATE SET display_name=excluded.display_name`,
      ).run(tenantId, accountId, asString(s['displayName'], 'account_profile.displayName'));
      return;
    }

    case 'account_avatar': {
      const [tenantId, accountId] = requireAccountScope(m.scope, s, 'account_avatar');
      const dataUrl =
        typeof s['dataUrl'] === 'string'
          ? s['dataUrl']
          : m.blobs?.['avatar']
            ? Buffer.from(m.blobs['avatar']).toString('utf8')
            : asString(s['dataUrl'], 'account_avatar.dataUrl');
      prepareCached(
        db,
        `INSERT INTO account_avatars (tenant_id, account_id, data_url)
         VALUES (?, ?, ?)
         ON CONFLICT(tenant_id, account_id) DO UPDATE SET data_url=excluded.data_url`,
      ).run(tenantId, accountId, dataUrl);
      return;
    }

    case 'account_session': {
      const [tenantId, accountId] = requireAccountScope(m.scope, s, 'account_session');
      const tokenHash = typeof s['tokenHash'] === 'string' ? s['tokenHash'] : keyString(m.key);
      prepareCached(
        db,
        `INSERT INTO account_sessions (token_hash, tenant_id, account_id, expires_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(token_hash) DO UPDATE SET
           tenant_id=excluded.tenant_id,
           account_id=excluded.account_id,
           expires_at=excluded.expires_at`,
      ).run(tokenHash, tenantId, accountId, asString(s['expiresAt'], 'account_session.expiresAt'));
      return;
    }

    case 'guest_space': {
      const tenantId =
        typeof s['tenantId'] === 'string'
          ? s['tenantId']
          : typeof m.scope.tenantId === 'string'
            ? m.scope.tenantId
            : keyString(m.key);
      prepareCached(
        db,
        `INSERT INTO local_guest_spaces (tenant_id, account_id)
         VALUES (?, ?)
         ON CONFLICT(tenant_id) DO UPDATE SET account_id=excluded.account_id`,
      ).run(tenantId, asString(s['accountId'], 'guest_space.accountId'));
      return;
    }

    case 'goal': {
      const [tenantId, accountId, agentId] = requireDataScope(m.scope, 'goal');
      const goalId = typeof s['goalId'] === 'string' ? s['goalId'] : keyString(m.key);
      prepareCached(
        db,
        `INSERT INTO goals (
           goal_id, tenant_id, account_id, agent_id, owner_principal_id, title, description,
           domain, kind, home_conversation_id, done_when, rules_json, state,
           revision, generation, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(goal_id) DO UPDATE SET
           tenant_id=excluded.tenant_id,
           account_id=excluded.account_id,
           agent_id=excluded.agent_id,
           owner_principal_id=excluded.owner_principal_id,
           title=excluded.title,
           description=excluded.description,
           domain=excluded.domain,
           kind=excluded.kind,
           home_conversation_id=excluded.home_conversation_id,
           done_when=excluded.done_when,
           rules_json=excluded.rules_json,
           state=excluded.state,
           revision=excluded.revision,
           generation=excluded.generation,
           created_at=excluded.created_at,
           updated_at=excluded.updated_at`,
      ).run(
        goalId,
        tenantId,
        accountId,
        agentId,
        asString(s['ownerPrincipalId'], 'goal.ownerPrincipalId'),
        asString(s['title'], 'goal.title'),
        asString(s['description'], 'goal.description'),
        asNullableString(s['domain']),
        asString(s['kind'], 'goal.kind'),
        asString(s['homeConversationId'], 'goal.homeConversationId'),
        JSON.stringify(s['doneWhen'] ?? []),
        JSON.stringify(s['rules'] ?? []),
        asString(s['state'], 'goal.state'),
        asNumber(s['revision'], 'goal.revision'),
        asNumber(s['generation'], 'goal.generation'),
        asString(s['createdAt'], 'goal.createdAt'),
        asString(s['updatedAt'], 'goal.updatedAt'),
      );
      return;
    }

    case 'goal_session': {
      const goalId = typeof s['goalId'] === 'string' ? s['goalId'] : keyString(m.key);
      prepareCached(
        db,
        `INSERT INTO goal_sessions (
           goal_id, goal_session_id, plan_version, checkpoint_version,
           current_round_id, pending_event_ids, state
         ) VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(goal_id) DO UPDATE SET
           goal_session_id=excluded.goal_session_id,
           plan_version=excluded.plan_version,
           checkpoint_version=excluded.checkpoint_version,
           current_round_id=excluded.current_round_id,
           pending_event_ids=excluded.pending_event_ids,
           state=excluded.state`,
      ).run(
        goalId,
        asString(s['goalSessionId'], 'goal_session.goalSessionId'),
        asNumber(s['planVersion'] ?? 0, 'goal_session.planVersion'),
        asNumber(s['checkpointVersion'] ?? 0, 'goal_session.checkpointVersion'),
        asNullableString(s['currentRoundId']),
        JSON.stringify(s['pendingEventIds'] ?? []),
        asString(s['state'] ?? 'idle', 'goal_session.state'),
      );
      return;
    }

    case 'task': {
      const [tenantId, accountId, agentId] = requireDataScope(m.scope, 'task');
      const taskId = typeof s['taskId'] === 'string' ? s['taskId'] : keyString(m.key);
      prepareCached(
        db,
        `INSERT INTO tasks (
           task_id, tenant_id, account_id, agent_id, goal_id, conversation_id,
           worker, title, description, done_when, depends_on, state,
           revision, created_at, updated_at, check_at, due_at, confirmation
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(task_id) DO UPDATE SET
           tenant_id=excluded.tenant_id,
           account_id=excluded.account_id,
           agent_id=excluded.agent_id,
           goal_id=excluded.goal_id,
           conversation_id=excluded.conversation_id,
           worker=excluded.worker,
           title=excluded.title,
           description=excluded.description,
           done_when=excluded.done_when,
           depends_on=excluded.depends_on,
           state=excluded.state,
           revision=excluded.revision,
           created_at=excluded.created_at,
           updated_at=excluded.updated_at,
           check_at=excluded.check_at,
           due_at=excluded.due_at,
           confirmation=excluded.confirmation`,
      ).run(
        taskId,
        tenantId,
        accountId,
        agentId,
        asNullableString(s['goalId']),
        asNullableString(s['conversationId']),
        asString(s['worker'], 'task.worker'),
        asString(s['title'], 'task.title'),
        asString(s['description'], 'task.description'),
        JSON.stringify(s['doneWhen'] ?? []),
        JSON.stringify(s['dependsOn'] ?? []),
        asString(s['state'], 'task.state'),
        asNumber(s['revision'], 'task.revision'),
        asString(s['createdAt'], 'task.createdAt'),
        asString(s['updatedAt'], 'task.updatedAt'),
        asNullableString(s['checkAt']),
        asNullableString(s['dueAt']),
        s['confirmation'] === null || s['confirmation'] === undefined
          ? null
          : JSON.stringify(s['confirmation']),
      );
      return;
    }

    case 'task_confirmation': {
      const [tenantId, accountId, agentId] = requireDataScope(m.scope, 'task_confirmation');
      const confirmationId =
        typeof s['confirmationId'] === 'string' ? s['confirmationId'] : keyString(m.key);
      const receiptJson =
        typeof s['receipt'] === 'string' ? s['receipt'] : JSON.stringify(s['receipt']);
      prepareCached(
        db,
        `INSERT INTO task_confirmation_responses (
           confirmation_id, task_id, tenant_id, account_id, agent_id, principal_id, receipt, delivered
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(confirmation_id) DO UPDATE SET
           task_id=excluded.task_id,
           tenant_id=excluded.tenant_id,
           account_id=excluded.account_id,
           agent_id=excluded.agent_id,
           principal_id=excluded.principal_id,
           receipt=excluded.receipt,
           delivered=excluded.delivered`,
      ).run(
        confirmationId,
        asString(s['taskId'], 'task_confirmation.taskId'),
        tenantId,
        accountId,
        agentId,
        asString(s['principalId'], 'task_confirmation.principalId'),
        receiptJson,
        s['delivered'] ? 1 : 0,
      );
      return;
    }

    case 'goal_progress': {
      const [tenantId, accountId, agentId] = requireDataScope(m.scope, 'goal_progress');
      const seq = asNumber(s['seq'], 'goal_progress.seq');
      const progressId = typeof s['progressId'] === 'string' ? s['progressId'] : keyString(m.key);
      const existing = prepareCached(
        db,
        'SELECT tenant_id, account_id, agent_id, progress_id FROM progress WHERE seq = ?',
      ).get(seq);
      if (
        existing &&
        (String(existing['tenant_id']) !== tenantId ||
          String(existing['account_id']) !== accountId ||
          String(existing['agent_id']) !== agentId ||
          String(existing['progress_id']) !== progressId)
      ) {
        throw new ApplicationError('conflict', 'integer_pk_identity_conflict');
      }
      prepareCached(
        db,
        `INSERT INTO progress (
           seq, progress_id, tenant_id, account_id, agent_id, owner_id,
           subject_type, subject_id, operation_id, summary, content,
           card_json, evidence_refs, actor_type, actor_id, run_id, recorded_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(seq) DO UPDATE SET
           progress_id=excluded.progress_id,
           tenant_id=excluded.tenant_id,
           account_id=excluded.account_id,
           agent_id=excluded.agent_id,
           owner_id=excluded.owner_id,
           subject_type=excluded.subject_type,
           subject_id=excluded.subject_id,
           operation_id=excluded.operation_id,
           summary=excluded.summary,
           content=excluded.content,
           card_json=excluded.card_json,
           evidence_refs=excluded.evidence_refs,
           actor_type=excluded.actor_type,
           actor_id=excluded.actor_id,
           run_id=excluded.run_id,
           recorded_at=excluded.recorded_at`,
      ).run(
        seq,
        progressId,
        tenantId,
        accountId,
        agentId,
        asString(s['ownerId'], 'goal_progress.ownerId'),
        asString(s['subjectType'], 'goal_progress.subjectType'),
        asString(s['subjectId'], 'goal_progress.subjectId'),
        asString(s['operationId'], 'goal_progress.operationId'),
        asString(s['summary'], 'goal_progress.summary'),
        asString(s['content'], 'goal_progress.content'),
        s['card'] === null || s['card'] === undefined ? null : JSON.stringify(s['card']),
        JSON.stringify(s['evidenceRefs'] ?? []),
        asString(s['actorType'], 'goal_progress.actorType'),
        asString(s['actorId'], 'goal_progress.actorId'),
        asNullableString(s['runId']),
        asString(s['recordedAt'], 'goal_progress.recordedAt'),
      );
      advanceSequenceHighWaterMark(db, 'progress', seq);
      return;
    }

    case 'memory_document': {
      const [tenantId, accountId, agentId] = requireDataScope(m.scope, 'memory_document');
      const memoryId = typeof s['memoryId'] === 'string' ? s['memoryId'] : keyString(m.key);
      const keywordVersion = s['keywordVersion'] != null ? String(s['keywordVersion']) : '';
      prepareCached(
        db,
        `INSERT INTO memory_documents (
           tenant, account, agent, id, revision, status, document, content_hash, context,
           keyword_version, vector_profile, graph_profile, vector_state, graph_state,
           vector_reason, graph_reason, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(tenant, account, agent, id) DO UPDATE SET
           revision=excluded.revision,
           status=excluded.status,
           document=excluded.document,
           content_hash=excluded.content_hash,
           context=excluded.context,
           keyword_version=CASE WHEN excluded.keyword_version='' THEN memory_documents.keyword_version ELSE excluded.keyword_version END,
           vector_profile=excluded.vector_profile,
           graph_profile=excluded.graph_profile,
           vector_state=excluded.vector_state,
           graph_state=excluded.graph_state,
           vector_reason=excluded.vector_reason,
           graph_reason=excluded.graph_reason,
           created_at=excluded.created_at,
           updated_at=excluded.updated_at`,
      ).run(
        tenantId,
        accountId,
        agentId,
        memoryId,
        asNumber(s['revision'], 'memory_document.revision'),
        asString(s['status'], 'memory_document.status'),
        s['document'] === null || s['document'] === undefined
          ? null
          : JSON.stringify(s['document']),
        asNullableString(s['contentHash']),
        JSON.stringify(s['context']),
        keywordVersion,
        asNullableString(s['vectorProfile']),
        asNullableString(s['graphProfile']),
        asString(s['vectorState'], 'memory_document.vectorState'),
        asString(s['graphState'], 'memory_document.graphState'),
        asNullableString(s['vectorReason']),
        asNullableString(s['graphReason']),
        asString(s['createdAt'], 'memory_document.createdAt'),
        asString(s['updatedAt'], 'memory_document.updatedAt'),
      );
      return;
    }

    case 'memory_operation': {
      const [tenantId, accountId, agentId] = requireDataScope(m.scope, 'memory_operation');
      prepareCached(
        db,
        `INSERT INTO memory_operations (tenant, account, agent, principal, operation_id, request_hash, receipt)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(tenant, account, agent, principal, operation_id) DO UPDATE SET
           request_hash=excluded.request_hash,
           receipt=excluded.receipt`,
      ).run(
        tenantId,
        accountId,
        agentId,
        asString(s['principalId'], 'memory_operation.principalId'),
        asString(s['operationId'], 'memory_operation.operationId'),
        asString(s['requestHash'], 'memory_operation.requestHash'),
        JSON.stringify(s['receipt']),
      );
      return;
    }

    case 'memory_chunk': {
      const [tenantId, accountId, agentId] = requireDataScope(m.scope, 'memory_chunk');
      const memoryId = asString(s['memoryId'], 'memory_chunk.memoryId');
      const chunkId = asString(s['chunkId'], 'memory_chunk.chunkId');
      const revision = asNumber(s['revision'], 'memory_chunk.revision');
      const chunkValue = JSON.stringify(s['chunk']);
      const row = prepareCached(
        db,
        `INSERT INTO memory_chunks (tenant, account, agent, memory_id, revision, chunk_id, value)
           VALUES (?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(tenant, account, agent, memory_id, chunk_id) DO UPDATE SET
             revision=excluded.revision,
             value=excluded.value
           RETURNING rowid`,
      ).get(tenantId, accountId, agentId, memoryId, revision, chunkId, chunkValue)!;
      const rowid = Number(row['rowid']);
      prepareCached(db, 'DELETE FROM memory_fts WHERE rowid=?').run(rowid);
      prepareCached(
        db,
        'INSERT INTO memory_fts (rowid, title_tokens, search_text) VALUES (?, ?, ?)',
      ).run(rowid, String(s['searchTitle'] ?? ''), String(s['searchText'] ?? ''));
      return;
    }

    case 'memory_vector': {
      const [tenantId, accountId, agentId] = requireDataScope(m.scope, 'memory_vector');
      let vectorJson: string;
      if (Array.isArray(s['vector'])) {
        vectorJson = JSON.stringify(s['vector']);
      } else if (m.blobs?.['vector']) {
        const blob = m.blobs['vector'];
        vectorJson = JSON.stringify(
          Array.from(new Float32Array(blob.buffer, blob.byteOffset, blob.byteLength / 4)),
        );
      } else {
        throw new TypeError('Expected vector array or blob for memory_vector');
      }
      prepareCached(
        db,
        `INSERT INTO memory_vectors (
           tenant, account, agent, memory_id, revision, profile,
           chunk_id, segment_id, source_span, vector
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(tenant, account, agent, memory_id, profile, chunk_id, segment_id) DO UPDATE SET
           revision=excluded.revision,
           source_span=excluded.source_span,
           vector=excluded.vector`,
      ).run(
        tenantId,
        accountId,
        agentId,
        asString(s['memoryId'], 'memory_vector.memoryId'),
        asNumber(s['revision'], 'memory_vector.revision'),
        asString(s['profile'], 'memory_vector.profile'),
        asString(s['chunkId'], 'memory_vector.chunkId'),
        asString(s['segmentId'], 'memory_vector.segmentId'),
        s['sourceSpan'] === null || s['sourceSpan'] === undefined
          ? null
          : JSON.stringify(s['sourceSpan']),
        vectorJson,
      );
      return;
    }

    case 'memory_graph': {
      const [tenantId, accountId, agentId] = requireDataScope(m.scope, 'memory_graph');
      const vectorBlob =
        m.blobs?.['vector'] ??
        (Array.isArray(s['vector'])
          ? new Uint8Array(new Float32Array(s['vector'] as number[]).buffer)
          : null);
      prepareCached(
        db,
        `INSERT INTO memory_graph (
           tenant, account, agent, memory_id, revision, profile,
           fact_id, chunk_id, fact, vector
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(tenant, account, agent, memory_id, profile, fact_id) DO UPDATE SET
           revision=excluded.revision,
           chunk_id=excluded.chunk_id,
           fact=excluded.fact,
           vector=excluded.vector`,
      ).run(
        tenantId,
        accountId,
        agentId,
        asString(s['memoryId'], 'memory_graph.memoryId'),
        asNumber(s['revision'], 'memory_graph.revision'),
        asString(s['profile'], 'memory_graph.profile'),
        asString(s['factId'], 'memory_graph.factId'),
        asString(s['chunkId'], 'memory_graph.chunkId'),
        JSON.stringify(s['fact']),
        vectorBlob,
      );
      return;
    }

    case 'memory_job': {
      const [tenantId, accountId, agentId] = requireDataScope(m.scope, 'memory_job');
      const jobId = typeof s['jobId'] === 'string' ? s['jobId'] : keyString(m.key);
      prepareCached(
        db,
        `INSERT INTO memory_jobs (
           id, tenant, account, agent, memory_id, revision, kind, profile,
           state, claim_token, context, reason, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           tenant=excluded.tenant,
           account=excluded.account,
           agent=excluded.agent,
           memory_id=excluded.memory_id,
           revision=excluded.revision,
           kind=excluded.kind,
           profile=excluded.profile,
           state=excluded.state,
           claim_token=excluded.claim_token,
           context=excluded.context,
           reason=excluded.reason,
           created_at=excluded.created_at,
           updated_at=excluded.updated_at`,
      ).run(
        jobId,
        tenantId,
        accountId,
        agentId,
        asString(s['memoryId'], 'memory_job.memoryId'),
        asNumber(s['revision'], 'memory_job.revision'),
        asString(s['kind'], 'memory_job.kind'),
        asString(s['profile'], 'memory_job.profile'),
        asString(s['state'], 'memory_job.state'),
        asNullableString(s['claimToken']),
        JSON.stringify(s['context']),
        asNullableString(s['reason']),
        asString(s['createdAt'], 'memory_job.createdAt'),
        asString(s['updatedAt'], 'memory_job.updatedAt'),
      );
      return;
    }

    case 'memory_link': {
      const [tenantId, accountId, agentId] = requireDataScope(m.scope, 'memory_link');
      const linkType = asString(s['linkType'], 'memory_link.linkType');
      const profile = asString(s['profile'], 'memory_link.profile');
      const verdict = asString(s['verdict'], 'memory_link.verdict');
      const decidedAt = asString(s['decidedAt'], 'memory_link.decidedAt');
      if (linkType === 'entity') {
        prepareCached(
          db,
          `INSERT INTO memory_entity_links (tenant, account, agent, profile, left_key, right_key, verdict, decided_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(tenant, account, agent, profile, left_key, right_key) DO UPDATE SET
             verdict=excluded.verdict,
             decided_at=excluded.decided_at`,
        ).run(
          tenantId,
          accountId,
          agentId,
          profile,
          asString(s['leftKey'], 'memory_link.leftKey'),
          asString(s['rightKey'], 'memory_link.rightKey'),
          verdict,
          decidedAt,
        );
      } else if (linkType === 'fact') {
        prepareCached(
          db,
          `INSERT INTO memory_fact_links (tenant, account, agent, profile, effect_fact, cause_fact, verdict, decided_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(tenant, account, agent, profile, effect_fact, cause_fact) DO UPDATE SET
             verdict=excluded.verdict,
             decided_at=excluded.decided_at`,
        ).run(
          tenantId,
          accountId,
          agentId,
          profile,
          asString(s['effectFact'], 'memory_link.effectFact'),
          asString(s['causeFact'], 'memory_link.causeFact'),
          verdict,
          decidedAt,
        );
      } else {
        throw new TypeError(`Unknown memory_link linkType: ${linkType}`);
      }
      return;
    }

    case 'memory_graph_setting': {
      const [tenantId, accountId, agentId] = requireDataScope(m.scope, 'memory_graph_setting');
      prepareCached(
        db,
        `INSERT INTO memory_graph_settings (tenant, account, agent, enabled)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(tenant, account, agent) DO UPDATE SET enabled=excluded.enabled`,
      ).run(tenantId, accountId, agentId, s['enabled'] ? 1 : 0);
      return;
    }

    case 'recent_window': {
      const [tenantId, accountId, agentId] = requireDataScope(m.scope, 'recent_window');
      const windowId = typeof s['windowId'] === 'string' ? s['windowId'] : keyString(m.key);
      prepareCached(
        db,
        `INSERT INTO memory_extraction_windows (
           window_id, tenant, account, agent, source_kind, connection_id, conversation_id,
           thread_key, revision, state, opened_at, last_received_at, sealed_at, claim_token, lease_until
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(window_id) DO UPDATE SET
           tenant=excluded.tenant,
           account=excluded.account,
           agent=excluded.agent,
           source_kind=excluded.source_kind,
           connection_id=excluded.connection_id,
           conversation_id=excluded.conversation_id,
           thread_key=excluded.thread_key,
           revision=excluded.revision,
           state=excluded.state,
           opened_at=excluded.opened_at,
           last_received_at=excluded.last_received_at,
           sealed_at=excluded.sealed_at,
           claim_token=excluded.claim_token,
           lease_until=excluded.lease_until`,
      ).run(
        windowId,
        tenantId,
        accountId,
        agentId,
        asString(s['sourceKind'], 'recent_window.sourceKind'),
        asString(s['connectionId'], 'recent_window.connectionId'),
        asString(s['conversationId'], 'recent_window.conversationId'),
        asString(s['threadKey'] ?? '', 'recent_window.threadKey'),
        asNumber(s['revision'], 'recent_window.revision'),
        asString(s['state'], 'recent_window.state'),
        asNumber(s['openedAt'], 'recent_window.openedAt'),
        asNumber(s['lastReceivedAt'], 'recent_window.lastReceivedAt'),
        asNullableNumber(s['sealedAt']),
        asNullableString(s['claimToken']),
        asNullableNumber(s['leaseUntil']),
      );
      return;
    }

    case 'recent_message': {
      const [tenantId, accountId, agentId] = requireDataScope(m.scope, 'recent_message');
      const id = asNumber(s['id'], 'recent_message.id');
      const sourceKind = asString(s['sourceKind'], 'recent_message.sourceKind');
      const connectionId = asString(s['connectionId'], 'recent_message.connectionId');
      const conversationId = asString(s['conversationId'], 'recent_message.conversationId');
      const sourceMessageId = asString(s['sourceMessageId'], 'recent_message.sourceMessageId');
      const msgState = asString(s['state'], 'recent_message.state');
      const existing = prepareCached(
        db,
        `SELECT tenant, account, agent, source_kind, connection_id, conversation_id, source_message_id
           FROM memory_recent_messages WHERE id = ?`,
      ).get(id);
      if (
        existing &&
        (String(existing['tenant']) !== tenantId ||
          String(existing['account']) !== accountId ||
          String(existing['agent']) !== agentId ||
          String(existing['source_kind']) !== sourceKind ||
          String(existing['connection_id']) !== connectionId ||
          String(existing['conversation_id']) !== conversationId ||
          String(existing['source_message_id']) !== sourceMessageId)
      ) {
        throw new ApplicationError('conflict', 'integer_pk_identity_conflict');
      }
      prepareCached(
        db,
        `INSERT INTO memory_recent_messages (
           id, tenant, account, agent, source_kind, connection_id, conversation_id,
           thread_key, source_message_id, source_revision, sent_at, expires_at,
           author_id, author_role, reply_to_message_id, window_id, state, body
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           source_revision=excluded.source_revision,
           sent_at=excluded.sent_at,
           expires_at=excluded.expires_at,
           thread_key=excluded.thread_key,
           author_id=excluded.author_id,
           author_role=excluded.author_role,
           reply_to_message_id=excluded.reply_to_message_id,
           window_id=excluded.window_id,
           state=excluded.state,
           body=excluded.body`,
      ).run(
        id,
        tenantId,
        accountId,
        agentId,
        sourceKind,
        connectionId,
        conversationId,
        asString(s['threadKey'] ?? '', 'recent_message.threadKey'),
        sourceMessageId,
        asNumber(s['sourceRevision'], 'recent_message.sourceRevision'),
        asNumber(s['sentAt'], 'recent_message.sentAt'),
        asNumber(s['expiresAt'], 'recent_message.expiresAt'),
        asNullableString(s['authorId']),
        asNullableString(s['authorRole']),
        asNullableString(s['replyToMessageId']),
        asNullableString(s['windowId']),
        msgState,
        asString(s['body'] ?? '', 'recent_message.body'),
      );
      prepareCached(db, 'DELETE FROM memory_recent_fts WHERE rowid=?').run(id);
      if (
        msgState === 'active' &&
        typeof s['searchText'] === 'string' &&
        s['searchText'].length > 0
      ) {
        prepareCached(db, 'INSERT INTO memory_recent_fts (rowid, search_text) VALUES (?, ?)').run(
          id,
          s['searchText'],
        );
      }
      // On newly created AUTOINCREMENT tables SQLite updates sqlite_sequence automatically;
      // on legacy v1 tables without AUTOINCREMENT (where sqlite_sequence still exists from
      // memory_recent_jsonl_chunks), keep a durable high-water mark so delete + restart never
      // reuses recent_message IDs.
      advanceSequenceHighWaterMark(db, 'memory_recent_messages', id);
      return;
    }

    case 'recent_jsonl_import': {
      const [tenantId, accountId, agentId] = requireDataScope(m.scope, 'recent_jsonl_import');
      const id = typeof s['id'] === 'string' ? s['id'] : keyString(m.key);
      prepareCached(
        db,
        `INSERT INTO memory_recent_jsonl_imports (
           id, tenant, account, agent, import_key_hash, deleted, format,
           last_start_line, next_line, last_hash, last_added_chunks, last_skipped_records
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           deleted=excluded.deleted,
           format=excluded.format,
           last_start_line=excluded.last_start_line,
           next_line=excluded.next_line,
           last_hash=excluded.last_hash,
           last_added_chunks=excluded.last_added_chunks,
           last_skipped_records=excluded.last_skipped_records`,
      ).run(
        id,
        tenantId,
        accountId,
        agentId,
        asString(s['importKeyHash'], 'recent_jsonl_import.importKeyHash'),
        s['deleted'] ? 1 : 0,
        asNullableString(s['format']),
        asNullableNumber(s['lastStartLine']),
        asNullableNumber(s['nextLine']),
        asNullableString(s['lastHash']),
        asNullableNumber(s['lastAddedChunks']),
        asNullableNumber(s['lastSkippedRecords']),
      );
      return;
    }

    case 'recent_jsonl_chunk': {
      const [tenantId, accountId, agentId] = requireDataScope(m.scope, 'recent_jsonl_chunk');
      const rowId = asNumber(s['rowId'], 'recent_jsonl_chunk.rowId');
      const importId = asString(s['importId'], 'recent_jsonl_chunk.importId');
      const line = asNumber(s['line'], 'recent_jsonl_chunk.line');
      const part = asNumber(s['part'], 'recent_jsonl_chunk.part');
      const existing = prepareCached(
        db,
        `SELECT tenant, account, agent, import_id, line, part
           FROM memory_recent_jsonl_chunks WHERE row_id = ?`,
      ).get(rowId);
      if (
        existing &&
        (String(existing['tenant']) !== tenantId ||
          String(existing['account']) !== accountId ||
          String(existing['agent']) !== agentId ||
          String(existing['import_id']) !== importId ||
          Number(existing['line']) !== line ||
          Number(existing['part']) !== part)
      ) {
        throw new ApplicationError('conflict', 'integer_pk_identity_conflict');
      }
      prepareCached(
        db,
        `INSERT INTO memory_recent_jsonl_chunks (
           row_id, import_id, tenant, account, agent, line, part, body, role, occurred_at, indexed_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(row_id) DO UPDATE SET
           import_id=excluded.import_id,
           line=excluded.line,
           part=excluded.part,
           body=excluded.body,
           role=excluded.role,
           occurred_at=excluded.occurred_at,
           indexed_at=excluded.indexed_at`,
      ).run(
        rowId,
        importId,
        tenantId,
        accountId,
        agentId,
        line,
        part,
        asString(s['body'], 'recent_jsonl_chunk.body'),
        asString(s['role'], 'recent_jsonl_chunk.role'),
        asNullableString(s['occurredAt']),
        asNumber(s['indexedAt'], 'recent_jsonl_chunk.indexedAt'),
      );
      prepareCached(db, 'DELETE FROM memory_recent_jsonl_fts WHERE rowid=?').run(rowId);
      if (typeof s['searchText'] === 'string') {
        prepareCached(
          db,
          'INSERT INTO memory_recent_jsonl_fts (rowid, search_text) VALUES (?, ?)',
        ).run(rowId, s['searchText']);
      }
      advanceSequenceHighWaterMark(db, 'memory_recent_jsonl_chunks', rowId);
      return;
    }

    case 'model_usage': {
      const [tenantId, accountId, agentId] = requireDataScope(m.scope, 'model_usage');
      const id = typeof s['id'] === 'string' ? s['id'] : keyString(m.key);
      prepareCached(
        db,
        `INSERT INTO model_usage (
           tenant, account, agent, id, occurred_at, sequence, scenario, session_id, title,
           model, provider, input_tokens, output_tokens, cache_read_tokens,
           cache_write_tokens, reasoning_tokens, source
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(tenant, account, agent, id) DO UPDATE SET
           occurred_at=excluded.occurred_at,
           sequence=excluded.sequence,
           scenario=excluded.scenario,
           session_id=excluded.session_id,
           title=excluded.title,
           model=excluded.model,
           provider=excluded.provider,
           input_tokens=excluded.input_tokens,
           output_tokens=excluded.output_tokens,
           cache_read_tokens=excluded.cache_read_tokens,
           cache_write_tokens=excluded.cache_write_tokens,
           reasoning_tokens=excluded.reasoning_tokens,
           source=excluded.source`,
      ).run(
        tenantId,
        accountId,
        agentId,
        id,
        asString(s['occurredAt'], 'model_usage.occurredAt'),
        asNumber(s['sequence'], 'model_usage.sequence'),
        asString(s['scenario'], 'model_usage.scenario'),
        asString(s['sessionId'], 'model_usage.sessionId'),
        asString(s['title'], 'model_usage.title'),
        asNullableString(s['model']),
        asNullableString(s['provider']),
        asNullableNumber(s['inputTokens']),
        asNullableNumber(s['outputTokens']),
        asNullableNumber(s['cachedInputTokens']),
        asNullableNumber(s['cacheWriteTokens']),
        asNullableNumber(s['reasoningOutputTokens']),
        asString(s['source'] ?? 'unknown', 'model_usage.source'),
      );
      return;
    }

    case 'prompt_capture_setting': {
      const [tenantId, accountId, agentId] = requireDataScope(m.scope, 'prompt_capture_setting');
      const principal = typeof s['principalId'] === 'string' ? s['principalId'] : keyString(m.key);
      prepareCached(
        db,
        `INSERT INTO prompt_capture_enabled (tenant, account, agent, principal, enabled_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(tenant, account, agent, principal) DO UPDATE SET enabled_at=excluded.enabled_at`,
      ).run(
        tenantId,
        accountId,
        agentId,
        principal,
        asString(s['enabledAt'], 'prompt_capture_setting.enabledAt'),
      );
      return;
    }

    case 'prompt_capture': {
      const [tenantId, accountId, agentId] = requireDataScope(m.scope, 'prompt_capture');
      const id = typeof s['id'] === 'string' ? s['id'] : keyString(m.key);
      const body = m.blobs?.['body'];
      if (!(body instanceof Uint8Array)) {
        throw new TypeError('Missing Uint8Array blobs.body for prompt_capture');
      }
      const sectionsJson =
        typeof s['sections'] === 'string' ? s['sections'] : JSON.stringify(s['sections'] ?? []);
      const sql = enforceExpectedRevision
        ? `INSERT INTO prompt_captures (
             tenant, account, agent, principal, id, observation_id,
             captured_at, source, sections, body
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        : `INSERT INTO prompt_captures (
             tenant, account, agent, principal, id, observation_id,
             captured_at, source, sections, body
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET
             tenant=excluded.tenant,
             account=excluded.account,
             agent=excluded.agent,
             principal=excluded.principal,
             observation_id=excluded.observation_id,
             captured_at=excluded.captured_at,
             source=excluded.source,
             sections=excluded.sections,
             body=excluded.body`;
      prepareCached(db, sql).run(
        tenantId,
        accountId,
        agentId,
        asString(s['principalId'], 'prompt_capture.principalId'),
        id,
        asString(s['observationId'], 'prompt_capture.observationId'),
        asString(s['capturedAt'], 'prompt_capture.capturedAt'),
        asString(s['source'], 'prompt_capture.source'),
        sectionsJson,
        body,
      );
      return;
    }

    default:
      assertNever(m.entityType);
  }
}

function applyEntityDelete(db: DatabaseSync, table: string, m: EntityDeleteMutation): void {
  const { target } = m;

  switch (m.entityType) {
    case 'outbox': {
      if (target.kind !== 'key') {
        throw new Error(`Unsupported delete target kind "${target.kind}" for outbox`);
      }
      const tenantId = asString(m.scope.tenantId, 'outbox.scope.tenantId');
      const accountId = asString(m.scope.accountId, 'outbox.scope.accountId');
      const agentId = m.scope.agentId ?? '';
      prepareCached(
        db,
        `DELETE FROM ${table} WHERE tenant=? AND account=? AND agent=? AND collection='outbox' AND id=?`,
      ).run(tenantId, accountId, agentId, keyString(target.key));
      return;
    }

    case 'account': {
      if (target.kind !== 'key') {
        throw new Error(`Unsupported delete target kind "${target.kind}" for account`);
      }
      const [tenantId, accountId] = keyPair(target.key);
      prepareCached(db, 'DELETE FROM accounts WHERE tenant_id=? AND account_id=?').run(
        tenantId,
        accountId,
      );
      return;
    }

    case 'account_profile': {
      if (target.kind !== 'key') {
        throw new Error(`Unsupported delete target kind "${target.kind}" for account_profile`);
      }
      const [tenantId, accountId] = keyPair(target.key);
      prepareCached(db, 'DELETE FROM account_profiles WHERE tenant_id=? AND account_id=?').run(
        tenantId,
        accountId,
      );
      return;
    }

    case 'account_avatar': {
      if (target.kind !== 'key') {
        throw new Error(`Unsupported delete target kind "${target.kind}" for account_avatar`);
      }
      const [tenantId, accountId] = keyPair(target.key);
      prepareCached(db, 'DELETE FROM account_avatars WHERE tenant_id=? AND account_id=?').run(
        tenantId,
        accountId,
      );
      return;
    }

    case 'account_session': {
      if (target.kind === 'key') {
        prepareCached(db, 'DELETE FROM account_sessions WHERE token_hash=?').run(
          keyString(target.key),
        );
      } else if (target.kind === 'parent') {
        const [tenantId, accountId] = keyPair(target.parentKey);
        prepareCached(db, 'DELETE FROM account_sessions WHERE tenant_id=? AND account_id=?').run(
          tenantId,
          accountId,
        );
      } else if (target.kind === 'before') {
        if (target.field !== 'expiresAt' && target.field !== 'expires_at') {
          throw new Error(`Unsupported before field "${target.field}" for account_session`);
        }
        const clauses: string[] = [];
        const params: SQLInputValue[] = [];
        if (m.scope.tenantId !== undefined) {
          clauses.push('tenant_id=?');
          params.push(m.scope.tenantId);
        }
        if (m.scope.accountId !== undefined) {
          clauses.push('account_id=?');
          params.push(m.scope.accountId);
        }
        const prefix = clauses.length > 0 ? `${clauses.join(' AND ')} AND ` : '';
        prepareCached(db, `DELETE FROM account_sessions WHERE ${prefix}expires_at <= ?`).run(
          ...params,
          target.cutoff,
        );
      }
      return;
    }

    case 'guest_space': {
      if (target.kind !== 'key') {
        throw new Error(`Unsupported delete target kind "${target.kind}" for guest_space`);
      }
      prepareCached(db, 'DELETE FROM local_guest_spaces WHERE tenant_id=?').run(
        keyString(target.key),
      );
      return;
    }

    case 'goal': {
      if (target.kind !== 'key') {
        throw new Error(`Unsupported delete target kind "${target.kind}" for goal`);
      }
      const [tenantId, accountId, agentId] = requireDataScope(m.scope, 'goal.delete');
      prepareCached(
        db,
        'DELETE FROM goals WHERE tenant_id=? AND account_id=? AND agent_id=? AND goal_id=?',
      ).run(tenantId, accountId, agentId, keyString(target.key));
      return;
    }

    case 'goal_session': {
      if (target.kind === 'key') {
        prepareCached(db, 'DELETE FROM goal_sessions WHERE goal_id=?').run(keyString(target.key));
      } else if (target.kind === 'parent') {
        prepareCached(db, 'DELETE FROM goal_sessions WHERE goal_id=?').run(
          keyString(target.parentKey),
        );
      } else {
        throw new Error(`Unsupported delete target kind "${target.kind}" for goal_session`);
      }
      return;
    }

    case 'task': {
      const [tenantId, accountId, agentId] = requireDataScope(m.scope, 'task.delete');
      if (target.kind === 'key') {
        prepareCached(
          db,
          'DELETE FROM tasks WHERE tenant_id=? AND account_id=? AND agent_id=? AND task_id=?',
        ).run(tenantId, accountId, agentId, keyString(target.key));
      } else if (target.kind === 'parent') {
        prepareCached(
          db,
          'DELETE FROM tasks WHERE tenant_id=? AND account_id=? AND agent_id=? AND goal_id=?',
        ).run(tenantId, accountId, agentId, keyString(target.parentKey));
      } else {
        throw new Error(`Unsupported delete target kind "${target.kind}" for task`);
      }
      return;
    }

    case 'task_confirmation': {
      const [tenantId, accountId, agentId] = requireDataScope(m.scope, 'task_confirmation.delete');
      if (target.kind === 'key') {
        prepareCached(
          db,
          'DELETE FROM task_confirmation_responses WHERE tenant_id=? AND account_id=? AND agent_id=? AND confirmation_id=?',
        ).run(tenantId, accountId, agentId, keyString(target.key));
      } else if (target.kind === 'parent') {
        prepareCached(
          db,
          'DELETE FROM task_confirmation_responses WHERE tenant_id=? AND account_id=? AND agent_id=? AND task_id=?',
        ).run(tenantId, accountId, agentId, keyString(target.parentKey));
      } else {
        throw new Error(`Unsupported delete target kind "${target.kind}" for task_confirmation`);
      }
      return;
    }

    case 'goal_progress': {
      const [tenantId, accountId, agentId] = requireDataScope(m.scope, 'goal_progress.delete');
      if (target.kind === 'key') {
        prepareCached(
          db,
          'DELETE FROM progress WHERE tenant_id=? AND account_id=? AND agent_id=? AND progress_id=?',
        ).run(tenantId, accountId, agentId, keyString(target.key));
      } else if (target.kind === 'parent') {
        prepareCached(
          db,
          'DELETE FROM progress WHERE tenant_id=? AND account_id=? AND agent_id=? AND subject_id=?',
        ).run(tenantId, accountId, agentId, keyString(target.parentKey));
      } else {
        throw new Error(`Unsupported delete target kind "${target.kind}" for goal_progress`);
      }
      return;
    }

    case 'memory_document': {
      if (target.kind !== 'key') {
        throw new Error(`Unsupported delete target kind "${target.kind}" for memory_document`);
      }
      const [tenantId, accountId, agentId] = requireDataScope(m.scope, 'memory_document.delete');
      prepareCached(
        db,
        'DELETE FROM memory_documents WHERE tenant=? AND account=? AND agent=? AND id=?',
      ).run(tenantId, accountId, agentId, keyString(target.key));
      return;
    }

    case 'memory_operation': {
      if (target.kind !== 'key') {
        throw new Error(`Unsupported delete target kind "${target.kind}" for memory_operation`);
      }
      const [tenantId, accountId, agentId] = requireDataScope(m.scope, 'memory_operation.delete');
      const [principalId, operationId] = keyPair(target.key);
      prepareCached(
        db,
        'DELETE FROM memory_operations WHERE tenant=? AND account=? AND agent=? AND principal=? AND operation_id=?',
      ).run(tenantId, accountId, agentId, principalId, operationId);
      return;
    }

    case 'memory_chunk': {
      const [tenantId, accountId, agentId] = requireDataScope(m.scope, 'memory_chunk.delete');
      if (target.kind === 'parent') {
        const memoryId = keyString(target.parentKey);
        prepareCached(
          db,
          'DELETE FROM memory_fts WHERE rowid IN (SELECT rowid FROM memory_chunks WHERE tenant=? AND account=? AND agent=? AND memory_id=?)',
        ).run(tenantId, accountId, agentId, memoryId);
        prepareCached(
          db,
          'DELETE FROM memory_chunks WHERE tenant=? AND account=? AND agent=? AND memory_id=?',
        ).run(tenantId, accountId, agentId, memoryId);
      } else if (target.kind === 'key') {
        const [memoryId, chunkId] = keyPair(target.key);
        prepareCached(
          db,
          'DELETE FROM memory_fts WHERE rowid IN (SELECT rowid FROM memory_chunks WHERE tenant=? AND account=? AND agent=? AND memory_id=? AND chunk_id=?)',
        ).run(tenantId, accountId, agentId, memoryId, chunkId);
        prepareCached(
          db,
          'DELETE FROM memory_chunks WHERE tenant=? AND account=? AND agent=? AND memory_id=? AND chunk_id=?',
        ).run(tenantId, accountId, agentId, memoryId, chunkId);
      } else {
        throw new Error(`Unsupported delete target kind "${target.kind}" for memory_chunk`);
      }
      return;
    }

    case 'memory_vector': {
      const [tenantId, accountId, agentId] = requireDataScope(m.scope, 'memory_vector.delete');
      if (target.kind === 'parent') {
        if (Array.isArray(target.parentKey)) {
          const [memoryId, profile] = keyPair(target.parentKey);
          prepareCached(
            db,
            'DELETE FROM memory_vectors WHERE tenant=? AND account=? AND agent=? AND memory_id=? AND profile=?',
          ).run(tenantId, accountId, agentId, memoryId, profile);
        } else {
          prepareCached(
            db,
            'DELETE FROM memory_vectors WHERE tenant=? AND account=? AND agent=? AND memory_id=?',
          ).run(tenantId, accountId, agentId, keyString(target.parentKey));
        }
      } else if (target.kind === 'key') {
        if (!Array.isArray(target.key) || target.key.length !== 4) {
          throw new TypeError(
            'Expected 4-tuple key [memoryId, profile, chunkId, segmentId] for memory_vector',
          );
        }
        prepareCached(
          db,
          'DELETE FROM memory_vectors WHERE tenant=? AND account=? AND agent=? AND memory_id=? AND profile=? AND chunk_id=? AND segment_id=?',
        ).run(
          tenantId,
          accountId,
          agentId,
          String(target.key[0]),
          String(target.key[1]),
          String(target.key[2]),
          String(target.key[3]),
        );
      } else {
        throw new Error(`Unsupported delete target kind "${target.kind}" for memory_vector`);
      }
      return;
    }

    case 'memory_graph': {
      const [tenantId, accountId, agentId] = requireDataScope(m.scope, 'memory_graph.delete');
      if (target.kind === 'parent') {
        if (Array.isArray(target.parentKey)) {
          const [memoryId, profile] = keyPair(target.parentKey);
          prepareCached(
            db,
            'DELETE FROM memory_graph WHERE tenant=? AND account=? AND agent=? AND memory_id=? AND profile=?',
          ).run(tenantId, accountId, agentId, memoryId, profile);
        } else {
          prepareCached(
            db,
            'DELETE FROM memory_graph WHERE tenant=? AND account=? AND agent=? AND memory_id=?',
          ).run(tenantId, accountId, agentId, keyString(target.parentKey));
        }
      } else if (target.kind === 'key') {
        if (!Array.isArray(target.key) || target.key.length !== 3) {
          throw new TypeError('Expected 3-tuple key [memoryId, profile, factId] for memory_graph');
        }
        prepareCached(
          db,
          'DELETE FROM memory_graph WHERE tenant=? AND account=? AND agent=? AND memory_id=? AND profile=? AND fact_id=?',
        ).run(
          tenantId,
          accountId,
          agentId,
          String(target.key[0]),
          String(target.key[1]),
          String(target.key[2]),
        );
      } else {
        throw new Error(`Unsupported delete target kind "${target.kind}" for memory_graph`);
      }
      return;
    }

    case 'memory_job': {
      const [tenantId, accountId, agentId] = requireDataScope(m.scope, 'memory_job.delete');
      if (target.kind === 'key') {
        prepareCached(
          db,
          'DELETE FROM memory_jobs WHERE tenant=? AND account=? AND agent=? AND id=?',
        ).run(tenantId, accountId, agentId, keyString(target.key));
      } else if (target.kind === 'parent') {
        prepareCached(
          db,
          'DELETE FROM memory_jobs WHERE tenant=? AND account=? AND agent=? AND memory_id=?',
        ).run(tenantId, accountId, agentId, keyString(target.parentKey));
      } else {
        throw new Error(`Unsupported delete target kind "${target.kind}" for memory_job`);
      }
      return;
    }

    case 'memory_link': {
      if (target.kind !== 'key' || !Array.isArray(target.key) || target.key.length !== 4) {
        throw new Error(
          'Expected 4-tuple key [linkType, profile, left/effect, right/cause] for memory_link',
        );
      }
      const [tenantId, accountId, agentId] = requireDataScope(m.scope, 'memory_link.delete');
      const [linkType, profile, first, second] = target.key.map(String);
      if (linkType === 'entity') {
        prepareCached(
          db,
          'DELETE FROM memory_entity_links WHERE tenant=? AND account=? AND agent=? AND profile=? AND left_key=? AND right_key=?',
        ).run(tenantId, accountId, agentId, profile!, first!, second!);
      } else if (linkType === 'fact') {
        prepareCached(
          db,
          'DELETE FROM memory_fact_links WHERE tenant=? AND account=? AND agent=? AND profile=? AND effect_fact=? AND cause_fact=?',
        ).run(tenantId, accountId, agentId, profile!, first!, second!);
      } else {
        throw new TypeError(`Unknown memory_link linkType: ${linkType}`);
      }
      return;
    }

    case 'memory_graph_setting': {
      const [tenantId, accountId, agentId] = requireDataScope(
        m.scope,
        'memory_graph_setting.delete',
      );
      prepareCached(
        db,
        'DELETE FROM memory_graph_settings WHERE tenant=? AND account=? AND agent=?',
      ).run(tenantId, accountId, agentId);
      return;
    }

    case 'recent_window': {
      if (target.kind !== 'key') {
        throw new Error(`Unsupported delete target kind "${target.kind}" for recent_window`);
      }
      const [tenantId, accountId, agentId] = requireDataScope(m.scope, 'recent_window.delete');
      prepareCached(
        db,
        'DELETE FROM memory_extraction_windows WHERE tenant=? AND account=? AND agent=? AND window_id=?',
      ).run(tenantId, accountId, agentId, keyString(target.key));
      return;
    }

    case 'recent_message': {
      const [tenantId, accountId, agentId] = requireDataScope(m.scope, 'recent_message.delete');
      if (target.kind === 'key') {
        // Trigger `memory_recent_delete_fts` automatically cleans `memory_recent_fts`.
        prepareCached(
          db,
          'DELETE FROM memory_recent_messages WHERE tenant=? AND account=? AND agent=? AND id=?',
        ).run(tenantId, accountId, agentId, keyNumber(target.key));
      } else if (target.kind === 'parent') {
        prepareCached(
          db,
          'DELETE FROM memory_recent_messages WHERE tenant=? AND account=? AND agent=? AND window_id=?',
        ).run(tenantId, accountId, agentId, keyString(target.parentKey));
      } else {
        throw new Error(`Unsupported delete target kind "${target.kind}" for recent_message`);
      }
      return;
    }

    case 'recent_jsonl_import': {
      if (target.kind !== 'key') {
        throw new Error(`Unsupported delete target kind "${target.kind}" for recent_jsonl_import`);
      }
      const [tenantId, accountId, agentId] = requireDataScope(
        m.scope,
        'recent_jsonl_import.delete',
      );
      prepareCached(
        db,
        'DELETE FROM memory_recent_jsonl_imports WHERE tenant=? AND account=? AND agent=? AND id=?',
      ).run(tenantId, accountId, agentId, keyString(target.key));
      return;
    }

    case 'recent_jsonl_chunk': {
      const [tenantId, accountId, agentId] = requireDataScope(m.scope, 'recent_jsonl_chunk.delete');
      // Trigger `memory_recent_jsonl_delete_fts` automatically cleans `memory_recent_jsonl_fts`.
      if (target.kind === 'parent') {
        prepareCached(
          db,
          'DELETE FROM memory_recent_jsonl_chunks WHERE tenant=? AND account=? AND agent=? AND import_id=?',
        ).run(tenantId, accountId, agentId, keyString(target.parentKey));
      } else if (target.kind === 'key') {
        if (Array.isArray(target.key) && target.key.length === 3) {
          prepareCached(
            db,
            'DELETE FROM memory_recent_jsonl_chunks WHERE tenant=? AND account=? AND agent=? AND import_id=? AND line=? AND part=?',
          ).run(
            tenantId,
            accountId,
            agentId,
            String(target.key[0]),
            asNumber(target.key[1], 'recent_jsonl_chunk.line'),
            asNumber(target.key[2], 'recent_jsonl_chunk.part'),
          );
        } else {
          prepareCached(
            db,
            'DELETE FROM memory_recent_jsonl_chunks WHERE tenant=? AND account=? AND agent=? AND row_id=?',
          ).run(tenantId, accountId, agentId, keyNumber(target.key));
        }
      } else {
        throw new Error(`Unsupported delete target kind "${target.kind}" for recent_jsonl_chunk`);
      }
      return;
    }

    case 'model_usage': {
      if (target.kind === 'key') {
        const [tenantId, accountId, agentId] = requireDataScope(m.scope, 'model_usage.delete');
        prepareCached(
          db,
          'DELETE FROM model_usage WHERE tenant=? AND account=? AND agent=? AND id=?',
        ).run(tenantId, accountId, agentId, keyString(target.key));
      } else if (target.kind === 'before') {
        if (target.field !== 'occurredAt' && target.field !== 'occurred_at') {
          throw new Error(`Unsupported before field "${target.field}" for model_usage`);
        }
        const scopeClause = buildOptionalScopeWhere(m.scope, ['tenant', 'account', 'agent']);
        prepareCached(db, `DELETE FROM model_usage WHERE ${scopeClause.sql}occurred_at < ?`).run(
          ...scopeClause.params,
          target.cutoff,
        );
      } else {
        throw new Error(`Unsupported delete target kind "${target.kind}" for model_usage`);
      }
      return;
    }

    case 'prompt_capture_setting': {
      if (target.kind !== 'key') {
        throw new Error(
          `Unsupported delete target kind "${target.kind}" for prompt_capture_setting`,
        );
      }
      const [tenantId, accountId, agentId] = requireDataScope(
        m.scope,
        'prompt_capture_setting.delete',
      );
      prepareCached(
        db,
        'DELETE FROM prompt_capture_enabled WHERE tenant=? AND account=? AND agent=? AND principal=?',
      ).run(tenantId, accountId, agentId, keyString(target.key));
      return;
    }

    case 'prompt_capture': {
      if (target.kind === 'key') {
        const [tenantId, accountId, agentId] = requireDataScope(m.scope, 'prompt_capture.delete');
        prepareCached(
          db,
          'DELETE FROM prompt_captures WHERE tenant=? AND account=? AND agent=? AND id=?',
        ).run(tenantId, accountId, agentId, keyString(target.key));
      } else if (target.kind === 'before') {
        if (target.field !== 'capturedAt' && target.field !== 'captured_at') {
          throw new Error(`Unsupported before field "${target.field}" for prompt_capture`);
        }
        const scopeClause = buildOptionalScopeWhere(m.scope, ['tenant', 'account', 'agent']);
        prepareCached(
          db,
          `DELETE FROM prompt_captures WHERE ${scopeClause.sql}captured_at < ?`,
        ).run(...scopeClause.params, target.cutoff);
      } else {
        throw new Error(`Unsupported delete target kind "${target.kind}" for prompt_capture`);
      }
      return;
    }

    default:
      assertNever(m.entityType);
  }
}

function applyMutation(
  db: DatabaseSync,
  table: string,
  mutation: LogicalMutation,
  enforceExpectedRevision: boolean,
): void {
  switch (mutation.op) {
    case 'record.put':
      applyRecordPut(db, table, mutation, enforceExpectedRevision);
      return;
    case 'record.delete':
      applyRecordDelete(db, table, mutation);
      return;
    case 'entity.put':
      applyEntityPut(db, table, mutation, enforceExpectedRevision);
      return;
    case 'entity.delete':
      applyEntityDelete(db, table, mutation);
      return;
  }
}

/**
 * Applies a single `LogicalMutationBatch` to a SQLite database inside one `BEGIN IMMEDIATE ... COMMIT`
 * transaction, preserving strict `PRAGMA foreign_keys = ON` and business triggers (e.g. `output_index`).
 */
export function applyMutationBatchToSqlite(
  db: DatabaseSync,
  batch: LogicalMutationBatch,
  options: SqliteWriteOptions = {},
): void {
  if (batch.mutations.length === 0) return;
  const table = assertSqlIdentifier(options.recordTable ?? 'records', 'record table');
  const enforceExpectedRevision = Boolean(options.isPrimary ?? options.enforceExpectedRevision);

  db.exec('BEGIN IMMEDIATE');
  try {
    for (const mutation of batch.mutations) {
      applyMutation(db, table, mutation, enforceExpectedRevision);
    }
    db.exec('COMMIT');
  } catch (error) {
    if (db.isTransaction) db.exec('ROLLBACK');
    throw error;
  }
}

/**
 * Applies multiple `LogicalMutationBatch`es atomically in a single `BEGIN IMMEDIATE ... COMMIT`
 * transaction (used for micro-batched asynchronous Peer replication).
 */
export function applyMutationBatchesToSqlite(
  db: DatabaseSync,
  batches: readonly LogicalMutationBatch[],
  options: SqliteWriteOptions = {},
): void {
  let hasAny = false;
  for (const batch of batches) {
    if (batch.mutations.length > 0) {
      hasAny = true;
      break;
    }
  }
  if (!hasAny) return;

  const table = assertSqlIdentifier(options.recordTable ?? 'records', 'record table');
  const enforceExpectedRevision = Boolean(options.isPrimary ?? options.enforceExpectedRevision);

  db.exec('BEGIN IMMEDIATE');
  try {
    for (const batch of batches) {
      for (const mutation of batch.mutations) {
        applyMutation(db, table, mutation, enforceExpectedRevision);
      }
    }
    db.exec('COMMIT');
  } catch (error) {
    if (db.isTransaction) db.exec('ROLLBACK');
    throw error;
  }
}
