import type { DatabaseSync } from 'node:sqlite';
import { createLogger } from '@hi-harness/observability';

// Keep the expression indexes and their range queries on exactly the same SQLite expressions.
const time = (field: string) => `julianday(CASE WHEN ${field} GLOB '[0-9]*' THEN ${field} END)`;
const point = time(`coalesce(value->>'$.evaluatedAt',value->>'$.createdAt',
  value->>'$.batch.events[0].receive_timestamp',value->>'$.input.events[0].event.timestamp',
  value->>'$.result.events[0].event.timestamp')`);
const started = time("value->>'$.run.startedAt'");
const ended = `coalesce(${time("value->>'$.run.endedAt'")},1e99)`;
const decisions = "collection IN ('event_batches','event_deliveries') AND json_valid(value)";
const runs =
  "collection='conversation-run-details' AND json_valid(value) AND value->>'$.run.startedAt' IS NOT NULL";

export const diagnosticTimeMigration = {
  version: 28,
  name: 'diagnostic-time',
  sql: '',
  apply(db: DatabaseSync) {
    // Diagnostic queries also work with the primary key. Building these partial
    // indexes scans records and can block startup on a populated database.
    if (db.prepare('SELECT 1 FROM records LIMIT 1').get()) {
      createLogger('storage').info('storage.diagnostic_indexes_deferred', { schemaVersion: 28 });
      return;
    }
    db.exec(`CREATE INDEX IF NOT EXISTS records_diagnostic_decision_time ON records (tenant,account,agent,collection,${point}) WHERE ${decisions};
    CREATE INDEX IF NOT EXISTS records_diagnostic_run_time ON records (tenant,account,agent,collection,${ended},${started}) WHERE ${runs};`);
  },
} as const;

const decisionRange = `${decisions} AND ${point} BETWEEN julianday(?) AND julianday(?)`;
const runRange = `${runs} AND ${ended}>=julianday(?) AND ${started}<=julianday(?)
  AND EXISTS (SELECT 1 FROM records AS view WHERE view.tenant=records.tenant AND view.account=records.account
    AND view.agent=records.agent AND view.collection='conversation-views' AND view.id=records.value->>'$.run.conversationId')`;
export const diagnosticPredicates = {
  events:
    "collection='events' AND julianday(json_extract(value,'$.received.event.timestamp')) BETWEEN julianday(?) AND julianday(?)",
  event_batches: decisionRange,
  event_deliveries: decisionRange,
  'conversation-run-details': runRange,
};
