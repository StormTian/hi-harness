import { ChannelError, type Event, type JsonValue } from '@hi-harness/contracts';
import {
  matchesOwner,
  object,
  ownerIdentities,
  planQuery,
  queryRows,
  QueryError,
  type QueryProblem,
} from './sync-query.js';
import type { McpToolCatalog, McpToolInfo } from '@hi-harness/mcp-client';
import type { WatchedSpace } from './config.js';
import {
  buildWorkItemEvent,
  computeWorkItemDigest,
  type WorkItemChangeKind,
  type WorkItemSnapshot,
} from './diff-engine.js';

const PREFERRED_SYNC_TOOLS = [
  'search_work_items',
  'list_work_items',
  'query_work_items',
  'filter_work_items',
  'get_view_work_items',
  'feishu_project_list_work_items',
  'meegle_list_work_items',
] as const;

function asString(value: unknown): string | undefined {
  if (typeof value === 'string' && value.trim()) return value.trim();
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return undefined;
}

function asIsoTimestamp(value: unknown): string | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) {
    const ms = value > 1e12 ? value : value * 1000;
    const date = new Date(ms);
    return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
  }
  if (typeof value === 'string' && value.trim()) {
    if (/^\d{10}(?:\d{3})?$/.test(value.trim())) return asIsoTimestamp(Number(value));
    const parsed = Date.parse(value);
    return Number.isNaN(parsed) ? undefined : new Date(parsed).toISOString();
  }
  return undefined;
}

function extractOwners(record: Record<string, unknown>): string[] {
  const candidates = [
    record.owners,
    record.current_owners,
    record.assignees,
    record.owner,
    record.assignee,
    record.current_status_operator,
  ];
  for (const candidate of candidates) {
    if (Array.isArray(candidate)) {
      const names = candidate
        .map((entry) => {
          if (typeof entry === 'string') return entry.trim();
          if (entry && typeof entry === 'object') {
            const obj = entry as Record<string, unknown>;
            return asString(obj.name ?? obj.name_cn ?? obj.user_key ?? obj.email ?? obj.id);
          }
          return undefined;
        })
        .filter((v): v is string => Boolean(v));
      if (names.length) return names;
    }
    const single = asString(candidate);
    if (single) return [single];
  }
  return [];
}

function extractFieldValue(
  record: Record<string, unknown>,
  keys: readonly string[],
): string | undefined {
  for (const key of keys) {
    const direct = record[key];
    const str = asString(direct);
    if (str) return str;
    if (direct && typeof direct === 'object' && !Array.isArray(direct)) {
      const obj = direct as Record<string, unknown>;
      const nested = asString(obj.label ?? obj.name ?? obj.value ?? obj.state_key);
      if (nested) return nested;
    }
  }
  return undefined;
}

/** Normalizes a raw work-item JSON record from Feishu Project MCP or webhook payloads. */
export function normalizeWorkItemRecord(
  raw: unknown,
  fallbackProjectKey: string,
): WorkItemSnapshot | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  const workItemId = asString(record.work_item_id ?? record.id ?? record.workItemId);
  const title = asString(record.name ?? record.title ?? record.summary);
  if (!workItemId || !title) return null;

  const projectKey = asString(record.project_key ?? record.projectKey) ?? fallbackProjectKey;
  const workItemType = extractFieldValue(record, [
    'work_item_type_key',
    'work_item_type',
    'workItemType',
    'type',
  ]);
  const status = extractFieldValue(record, ['work_item_status', 'status', 'state']);
  const currentNode = extractFieldValue(record, [
    'current_node',
    'currentNode',
    'node_name',
    'stage',
  ]);
  const priority = extractFieldValue(record, ['priority']);
  const dueDate = extractFieldValue(record, ['due_date', 'dueDate', 'schedule_end', 'deadline']);
  const updatedAt = asIsoTimestamp(record.updated_at ?? record.updatedAt ?? record.modify_time);
  const commentCountRaw = record.comment_count ?? record.commentCount;
  const commentCount =
    typeof commentCountRaw === 'number' && Number.isFinite(commentCountRaw)
      ? commentCountRaw
      : undefined;
  const url =
    asString(record.url ?? record.link) ??
    (workItemType
      ? `https://project.feishu.cn/${encodeURIComponent(projectKey)}/${encodeURIComponent(workItemType)}/detail/${encodeURIComponent(workItemId)}`
      : undefined);

  // Filtering reads the same identities, so a reassignment that only changes
  // `owner_keys` must still be visible in the snapshot. The paired identities
  // keep the label next to its key, so a renamed display label can be told
  // apart from an owner the record cannot identify.
  const identities = ownerIdentities(object(record));
  const stableOwnerKeys = [
    ...new Set(
      identities.flatMap((identity) => (identity.key === undefined ? [] : [identity.key])),
    ),
  ].sort();

  const base = {
    projectKey,
    workItemId,
    ...(workItemType ? { workItemType } : {}),
    title,
    ...(status ? { status } : {}),
    ...(currentNode ? { currentNode } : {}),
    owners: extractOwners(record),
    ...(stableOwnerKeys.length ? { ownerKeys: stableOwnerKeys } : {}),
    ...(identities.length ? { ownerIdentities: identities } : {}),
    ...(priority ? { priority } : {}),
    ...(dueDate ? { dueDate } : {}),
    ...(updatedAt ? { updatedAt } : {}),
    ...(commentCount !== undefined ? { commentCount } : {}),
    ...(url ? { url } : {}),
  };
  return {
    ...base,
    digest: computeWorkItemDigest(base),
  };
}

function candidates(tools: readonly (McpToolInfo & { access: string })[], configuredName?: string) {
  const rank = (name: string) => {
    const i = PREFERRED_SYNC_TOOLS.findIndex((n) => n === name);
    return i < 0 ? PREFERRED_SYNC_TOOLS.length : i;
  };
  return tools
    .filter(
      (tool) =>
        tool.access === 'read' &&
        (configuredName
          ? tool.name === configuredName
          : rank(tool.name) < PREFERRED_SYNC_TOOLS.length ||
            (/work[_-]?item/i.test(tool.name) && /(list|search|query|filter)/i.test(tool.name))),
    )
    .sort((a, b) => rank(a.name) - rank(b.name));
}

export async function selectSyncToolName(
  catalog: McpToolCatalog,
  configuredName: string | undefined,
  signal: AbortSignal,
): Promise<string | null> {
  return candidates(await catalog.listAll(signal), configuredName)[0]?.name ?? null;
}

export interface SpaceSyncResult {
  readonly structured: boolean;
  readonly toolName?: string;
  readonly items: readonly WorkItemSnapshot[];
  readonly reason?: 'no_sync_tool' | 'query_failed' | QueryProblem;
}

/**
 * Fetches watched work items via the connected Feishu Project MCP server.
 * Gracefully reports unstructured_mcp_output if the server returns prose/Markdown
 * instead of structured work-item JSON so callers can fall back to webhooks.
 */
export async function fetchWatchedSpaceViaMcp(input: {
  catalog: McpToolCatalog;
  space: WatchedSpace;
  userKey?: string;
  configuredToolName?: string;
  signal: AbortSignal;
}): Promise<SpaceSyncResult> {
  const { catalog, space, userKey, signal } = input;
  const tools = candidates(await catalog.listAll(signal), input.configuredToolName);
  let reason: SpaceSyncResult['reason'] = 'no_sync_tool';
  for (const tool of tools) {
    let plan;
    try {
      plan = planQuery(tool, space, userKey);
    } catch (error) {
      if (!(error instanceof QueryError)) throw error;
      reason = error.reason;
      continue;
    }
    const items = new Map<string, WorkItemSnapshot>();
    let view;
    const seen = new Set<string>();
    try {
      for await (const { row, initial } of queryRows(catalog, tool, plan, signal)) {
        if (view !== initial) {
          seen.clear();
          view = initial;
        }
        const item = normalizeWorkItemRecord(row, space.projectKey);
        if (!item) throw new QueryError('unstructured_mcp_output');
        if (item.projectKey !== space.projectKey) throw new QueryError('unsupported_filters');
        if (seen.has(item.workItemId)) throw new QueryError('incomplete_page');
        seen.add(item.workItemId);
        if (space.workItemTypes?.length) {
          if (!item.workItemType && !plan.types) throw new QueryError('unsupported_filters');
          if (item.workItemType && !space.workItemTypes.includes(item.workItemType)) continue;
        }
        if (space.onlyMine && !matchesOwner(object(row), userKey!, Boolean(plan.owner))) continue;
        const old = items.get(item.workItemId);
        if (!old || (old.updatedAt ?? '') <= (item.updatedAt ?? ''))
          items.set(item.workItemId, item);
      }
      return { structured: true, toolName: tool.name, items: [...items.values()] };
    } catch (error) {
      signal.throwIfAborted();
      if (
        error instanceof ChannelError &&
        (error.code === 'unauthorized' || error.code === 'insufficient_scope')
      )
        throw error;
      return {
        structured: false,
        toolName: tool.name,
        items: [],
        reason: error instanceof QueryError ? error.reason : 'query_failed',
      };
    }
  }
  return { structured: false, items: [], reason };
}

/** Converts a Feishu Project workflow automation webhook payload into a standardized Event. */
export function parseFeishuProjectWebhook(
  body: JsonValue,
  fallbackProjectKey = 'unknown',
): Event | null {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
  const payload = body as Record<string, unknown>;
  const data =
    payload.payload && typeof payload.payload === 'object' && !Array.isArray(payload.payload)
      ? (payload.payload as Record<string, unknown>)
      : payload.data && typeof payload.data === 'object' && !Array.isArray(payload.data)
        ? (payload.data as Record<string, unknown>)
        : payload;

  const projectKey =
    asString(data.project_key ?? data.projectKey ?? payload.project_key) ?? fallbackProjectKey;
  const snapshot = normalizeWorkItemRecord(data, projectKey);
  if (!snapshot) return null;

  const rawEventType =
    asString(payload.event_type ?? payload.event ?? data.event_type) ?? 'updated';
  const changeKind: WorkItemChangeKind = /node|transition|stage/i.test(rawEventType)
    ? 'node_transition'
    : /status|state/i.test(rawEventType)
      ? 'status_changed'
      : /owner|assign/i.test(rawEventType)
        ? 'owner_changed'
        : /comment|reply/i.test(rawEventType)
          ? 'comment_added'
          : /(?:^|[._-])(?:schedule|due|date|deadline)(?:$|[._-])/i.test(rawEventType)
            ? 'schedule_changed'
            : /create/i.test(rawEventType)
              ? 'created_or_assigned'
              : 'updated';

  const summary =
    asString(payload.summary ?? data.summary) ??
    `${rawEventType}${snapshot.currentNode ? ` | 节点: ${snapshot.currentNode}` : ''}${snapshot.status ? ` | 状态: ${snapshot.status}` : ''}`;

  const explicitEventId = asString(
    payload.event_id ?? payload.uuid ?? (data !== payload ? payload.id : undefined),
  );
  const occurredAt = asIsoTimestamp(payload.timestamp ?? data.updated_at);
  return buildWorkItemEvent({
    current: snapshot,
    changes: [changeKind],
    summary,
    source: 'webhook',
    ...(explicitEventId ? { explicitEventId: `fp-wh:${explicitEventId}` } : {}),
    ...(occurredAt ? { occurredAt } : {}),
  });
}
