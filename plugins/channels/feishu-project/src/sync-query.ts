import type { JsonValue } from '@hi-harness/contracts';
import type { McpToolCatalog, McpToolInfo } from '@hi-harness/mcp-client';
import type { WatchedSpace } from './config.js';

type RecordValue = Record<string, JsonValue>;
export type QueryProblem =
  | 'missing_user_key'
  | 'unsupported_filters'
  | 'unsupported_arguments'
  | 'incomplete_page'
  | 'unstructured_mcp_output';
export class QueryError extends Error {
  constructor(readonly reason: QueryProblem) {
    super(reason);
  }
}

export function object(value: unknown): RecordValue {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as RecordValue) : {};
}

function property(properties: RecordValue, ...names: string[]) {
  return names.find((name) => Object.hasOwn(properties, name));
}

export function planQuery(tool: McpToolInfo, space: WatchedSpace, userKey?: string) {
  const schema = tool.inputSchema;
  const props = object(schema.properties);
  const field = (...names: string[]) => property(props, ...names);
  const project = field('project_key', 'projectKey');
  if (!project) throw new QueryError('unsupported_arguments');
  const base: RecordValue = { [project]: space.projectKey };
  const user = field('user_key', 'userKey');
  if (user && userKey) base[user] = userKey;
  if (space.mql) {
    if (!field('mql')) throw new QueryError('unsupported_arguments');
    base.mql = space.mql;
  }
  const types = field('work_item_type_keys', 'workItemTypes');
  if (types && space.workItemTypes?.length) base[types] = space.workItemTypes;
  const owner = field('owner_key', 'ownerKey', 'owner', 'assignee_key');
  if (space.onlyMine) {
    if (!userKey) throw new QueryError('missing_user_key');
    if (owner) base[owner] = userKey;
  }
  const page = field('page_num', 'pageNum', 'page', 'page_number', 'pageNumber');
  const size = field('page_size', 'pageSize', 'limit');
  const cursor = field('cursor', 'page_token', 'pageToken', 'page_cursor', 'pageCursor');
  if (page) base[page] = 1;
  if (size) base[size] = 50;
  const views = field('view_ids', 'viewIds');
  const view = field('view_id', 'viewId');
  let queries = [base];
  if (space.viewIds?.length) {
    if (views) base[views] = space.viewIds;
    else if (view) queries = [...new Set(space.viewIds)].map((id) => ({ ...base, [view]: id }));
    else throw new QueryError('unsupported_filters');
  }
  const required = Array.isArray(schema.required) ? schema.required : [];
  if (required.some((name) => typeof name !== 'string' || !Object.hasOwn(queries[0]!, name)))
    throw new QueryError('unsupported_arguments');
  return { queries, props, project, page, cursor, owner, types, size };
}

/** The page size this query asked for, when the tool exposes one. */
function requestedPageSize(
  initial: RecordValue,
  plan: ReturnType<typeof planQuery>,
): number | undefined {
  if (!plan.size) return undefined;
  const value = initial[plan.size];
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

function unpack(value: JsonValue) {
  if (Array.isArray(value)) return { rows: value, meta: {} as RecordValue };
  const root = object(value);
  const body = { ...root, ...object(root.data) };
  const meta = { ...body, ...object(body.pagination) };
  const rows =
    body.items ??
    body.work_items ??
    body.workItems ??
    body.results ??
    (Array.isArray(body.data) ? body.data : body.list);
  if (!Array.isArray(rows)) throw new QueryError('unstructured_mcp_output');
  return { rows, meta };
}

function count(value: JsonValue | undefined) {
  if (value == null) return undefined;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0)
    throw new QueryError('incomplete_page');
  return value;
}

/** A partial view must never replace the checkpoint for the whole space. */
export async function* queryRows(
  catalog: McpToolCatalog,
  tool: McpToolInfo,
  plan: ReturnType<typeof planQuery>,
  signal: AbortSignal,
) {
  let budget = 100;
  for (const initial of plan.queries) {
    const cursors = new Set<string>();
    const pageSignatures = new Set<string>();
    let args = initial;
    let seen = 0;
    let total: number | undefined;
    let session: RecordValue | undefined;
    for (let pageNum = 1; ; pageNum++) {
      signal.throwIfAborted();
      if (--budget < 0) throw new QueryError('incomplete_page');
      const { rows, meta } = unpack(await catalog.execute(tool.name, args, { signal }));
      if (pageNum === 1 && initial.mql && meta.session_id && Array.isArray(meta.list)) {
        const group = object(meta.list[0]);
        total = count(group.count);
        if (total === undefined || meta.list.length !== 1) throw new QueryError('incomplete_page');
        if (total > rows.length) {
          const groups = group.group_infos;
          const id =
            Array.isArray(groups) && groups.length === 1 ? object(groups[0]).group_id : undefined;
          if (!id || !plan.props.session_id || !plan.props.group_pagination_list)
            throw new QueryError('incomplete_page');
          session = { session_id: meta.session_id, group_id: id };
        }
      }
      const declared = count(meta.total ?? meta.total_count ?? meta.totalCount);
      if (total !== undefined && declared !== undefined && total !== declared)
        throw new QueryError('incomplete_page');
      total ??= declared;
      seen += rows.length;
      for (const row of rows) yield { row, initial };
      const more = meta.has_more ?? meta.hasMore;
      const next =
        meta.next_cursor ?? meta.nextCursor ?? meta.next_page_token ?? meta.nextPageToken;
      if (more != null && typeof more !== 'boolean') throw new QueryError('incomplete_page');
      if (total !== undefined && (seen > total || (more === false && seen < total)))
        throw new QueryError('incomplete_page');
      if (more === undefined && !next && total === undefined && plan.page) {
        // Nothing declares the end of the result set. A page-number tool only
        // proves it ended with a short page, so a full page must be followed.
        const size = requestedPageSize(initial, plan);
        if (size === undefined) throw new QueryError('incomplete_page');
        if (rows.length < size) break;
      } else if (
        more !== true &&
        (more === false || !next) &&
        (total === undefined || seen === total)
      ) {
        break;
      }
      if (!rows.length || seen === total) throw new QueryError('incomplete_page');
      // A repeated page means the server ignored the requested page, so the
      // result set can never be proven complete.
      const signature = JSON.stringify(rows);
      if (pageSignatures.has(signature)) throw new QueryError('incomplete_page');
      pageSignatures.add(signature);
      if (session) {
        args = {
          [plan.project]: initial[plan.project]!,
          session_id: session.session_id!,
          group_pagination_list: [{ group_id: session.group_id!, page_num: pageNum + 1 }],
        };
      } else if (next && typeof next === 'string' && plan.cursor && !cursors.has(next)) {
        cursors.add(next);
        args = { ...initial, [plan.cursor]: next };
      } else if (!next && plan.page) {
        args = { ...initial, [plan.page]: pageNum + 1 };
      } else throw new QueryError('incomplete_page');
    }
  }
}

/** One owner as the record states it: a display label, a stable key, or both. */
export interface OwnerIdentity {
  readonly label?: string;
  readonly key?: string;
}

/** The label the record shows for one owner entry, if it shows any. */
function ownerLabel(entry: JsonValue, item: RecordValue): string | undefined {
  const raw =
    typeof entry === 'string'
      ? entry
      : (item.name ?? item.name_cn ?? item.user_key ?? item.email ?? item.id);
  if (typeof raw !== 'string' && typeof raw !== 'number') return undefined;
  const text = String(raw).trim();
  return text || undefined;
}

/**
 * Owners of one raw record with their labels and identities paired. Filtering
 * and snapshot comparison must agree on them: a record that only carries
 * `owner_keys` has to be compared by identity, because its display labels can
 * be absent, while an entry without a key can only be compared by its label.
 * Returns nothing when the record states no owner at all.
 */
export function ownerIdentities(record: RecordValue): OwnerIdentity[] {
  const raw =
    record.owner_keys ??
    record.owner_key ??
    record.owners ??
    record.current_owners ??
    record.assignees ??
    record.owner ??
    record.assignee;
  if (raw == null) return [];
  const list = Array.isArray(raw) ? raw : [raw];
  return list.map((entry) => {
    const item = object(entry);
    const key = typeof entry === 'string' ? entry : (item.user_key ?? item.userKey ?? item.id);
    const label = ownerLabel(entry, item);
    return {
      ...(label ? { label } : {}),
      ...(key == null ? {} : { key: String(key) }),
    };
  });
}

/**
 * Stable owner identities for one raw record. Filtering and snapshot comparison
 * must agree on them: a record that only carries `owner_keys` has to be compared
 * by identity, because its display labels can be absent. A null entry marks an
 * owner that cannot be verified.
 */
export function ownerKeys(record: RecordValue): (string | null)[] {
  const identities = ownerIdentities(record);
  // A record that states no owner still cannot be verified against a filter.
  return identities.length ? identities.map((identity) => identity.key ?? null) : [null];
}

export function matchesOwner(record: RecordValue, userKey: string, filtered: boolean) {
  const keys = ownerKeys(record);
  if (keys.some((key) => key === userKey)) return true;
  if (keys.some((key) => key === null)) {
    if (filtered) return true;
    throw new QueryError('unsupported_filters');
  }
  return false;
}
