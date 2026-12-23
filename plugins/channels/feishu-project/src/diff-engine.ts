import { createHash } from 'node:crypto';
import type { Event, JsonValue } from '@hi-harness/contracts';
import type { OwnerIdentity } from './sync-query.js';

export interface WorkItemSnapshot {
  readonly projectKey: string;
  readonly workItemId: string;
  readonly workItemType?: string;
  readonly title: string;
  readonly status?: string;
  readonly currentNode?: string;
  readonly owners: readonly string[];
  /** Stable owner identities. Labels stay in `owners` for display. */
  readonly ownerKeys?: readonly string[];
  /**
   * The same owners with label and identity paired, so a keyed owner can be
   * decided by its key alone. An entry without a key is an owner the record
   * cannot identify, so its label still decides a change.
   */
  readonly ownerIdentities?: readonly OwnerIdentity[];
  readonly priority?: string;
  readonly dueDate?: string;
  readonly updatedAt?: string;
  readonly commentCount?: number;
  readonly url?: string;
  readonly digest: string;
}

export interface FeishuProjectCheckpoint {
  readonly version: 1;
  readonly filters?: Record<string, string>;
  readonly initializedSpaces: Record<string, boolean>;
  readonly snapshots: Record<string, WorkItemSnapshot>;
  /**
   * Occurrence counters for unversioned changes. They advance only with a
   * committed checkpoint, so a retry before the commit recomputes the same ID
   * while a later transition back to an earlier state gets a new one.
   */
  readonly generations?: Record<string, number>;
}

export type WorkItemChangeKind =
  | 'created_or_assigned'
  | 'node_transition'
  | 'status_changed'
  | 'owner_changed'
  | 'schedule_changed'
  | 'comment_added'
  | 'updated';

export function emptyCheckpoint(): FeishuProjectCheckpoint {
  return { version: 1, initializedSpaces: {}, snapshots: {}, generations: {} };
}

export function parseCheckpoint(raw: JsonValue | null): FeishuProjectCheckpoint {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return emptyCheckpoint();
  const value = raw as Partial<FeishuProjectCheckpoint>;
  if (value.version !== 1) return emptyCheckpoint();
  return {
    version: 1,
    initializedSpaces:
      value.initializedSpaces && typeof value.initializedSpaces === 'object'
        ? { ...value.initializedSpaces }
        : {},
    ...(value.filters ? { filters: value.filters } : {}),
    snapshots: value.snapshots && typeof value.snapshots === 'object' ? { ...value.snapshots } : {},
    generations:
      value.generations && typeof value.generations === 'object' ? { ...value.generations } : {},
  };
}

export function snapshotKey(projectKey: string, workItemId: string): string {
  return `${projectKey}:${workItemId}`;
}

export function computeWorkItemDigest(item: Omit<WorkItemSnapshot, 'digest'>): string {
  return createHash('sha256')
    .update(
      JSON.stringify({
        title: item.title,
        status: item.status ?? null,
        currentNode: item.currentNode ?? null,
        owners: [...item.owners].sort(),
        ownerKeys: [...(item.ownerKeys ?? [])].sort(),
        priority: item.priority ?? null,
        dueDate: item.dueDate ?? null,
        commentCount: item.commentCount ?? null,
        updatedAt: item.updatedAt ?? null,
      }),
    )
    .digest('hex')
    .slice(0, 16);
}

function sameOwners(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  const sortedA = [...a].sort();
  const sortedB = [...b].sort();
  return sortedA.every((value, idx) => value === sortedB[idx]);
}

/** Labels stay for display; identities only fill in when no label exists. */
function displayOwners(item: WorkItemSnapshot): string {
  const labels = item.owners.length ? item.owners : (item.ownerKeys ?? []);
  return labels.join(', ') || '无';
}

/**
 * A reassignment can show up in the identities or only in the labels, because
 * an owner without a stable key is still an owner. Once both sides carry the
 * paired identities, a keyed owner is decided by its key alone, so renaming a
 * display label is not a reassignment, while an unkeyed owner is still compared
 * by label. A checkpoint written before the pairing existed falls back to
 * comparing identities and then labels.
 */
function ownersChanged(previous: WorkItemSnapshot, current: WorkItemSnapshot): boolean {
  const previousIdentities = previous.ownerIdentities;
  const currentIdentities = current.ownerIdentities;
  if (previousIdentities && currentIdentities)
    return !sameOwnerIdentities(previousIdentities, currentIdentities);
  const previousKeys = previous.ownerKeys ?? [];
  const currentKeys = current.ownerKeys ?? [];
  if (previousKeys.length && currentKeys.length && !sameOwners(previousKeys, currentKeys))
    return true;
  return !sameOwners(previous.owners, current.owners);
}

function sameOwnerIdentities(a: readonly OwnerIdentity[], b: readonly OwnerIdentity[]): boolean {
  const keyed = (list: readonly OwnerIdentity[]) =>
    list.flatMap((owner) => (owner.key === undefined ? [] : [owner.key])).sort();
  const unkeyed = (list: readonly OwnerIdentity[]) =>
    list.flatMap((owner) => (owner.key === undefined ? [owner.label ?? ''] : [])).sort();
  return sameOwners(keyed(a), keyed(b)) && sameOwners(unkeyed(a), unkeyed(b));
}

function detectChanges(
  previous: WorkItemSnapshot | undefined,
  current: WorkItemSnapshot,
): { kinds: WorkItemChangeKind[]; summaryParts: string[] } {
  if (!previous) {
    const parts = ['新增或新指派工作项'];
    if (current.currentNode) parts.push(`节点: ${current.currentNode}`);
    else if (current.status) parts.push(`状态: ${current.status}`);
    const owners = displayOwners(current);
    if (owners !== '无') parts.push(`负责人: ${owners}`);
    return { kinds: ['created_or_assigned'], summaryParts: parts };
  }

  const kinds: WorkItemChangeKind[] = [];
  const summaryParts: string[] = [];

  if (previous.currentNode !== current.currentNode && current.currentNode) {
    kinds.push('node_transition');
    summaryParts.push(`节点流转: ${previous.currentNode ?? '无'} → ${current.currentNode}`);
  }
  if (previous.status !== current.status && current.status) {
    kinds.push('status_changed');
    summaryParts.push(`状态变更: ${previous.status ?? '无'} → ${current.status}`);
  }
  if (ownersChanged(previous, current)) {
    kinds.push('owner_changed');
    summaryParts.push(`负责人变更: ${displayOwners(previous)} → ${displayOwners(current)}`);
  }
  if (previous.dueDate !== current.dueDate) {
    kinds.push('schedule_changed');
    summaryParts.push(`排期变更: ${previous.dueDate ?? '无'} → ${current.dueDate ?? '无'}`);
  }
  if (
    previous.commentCount !== undefined &&
    current.commentCount !== undefined &&
    current.commentCount > previous.commentCount
  ) {
    kinds.push('comment_added');
    summaryParts.push(`新增评论 (+${current.commentCount - previous.commentCount})`);
  }
  if (kinds.length === 0 && previous.digest !== current.digest) {
    kinds.push('updated');
    summaryParts.push('工作项内容更新');
  }
  return { kinds, summaryParts };
}

export function buildWorkItemEvent(input: {
  current: WorkItemSnapshot;
  previous?: WorkItemSnapshot;
  changes: readonly WorkItemChangeKind[];
  summary: string;
  source: 'poll' | 'webhook';
  watchedLabel?: string;
  explicitEventId?: string;
  occurredAt?: string;
  /** Committed occurrence counter for unversioned poll changes. */
  generation?: number;
}): Event {
  const { current, previous, changes, summary, source, watchedLabel } = input;
  const sourceConversationId = snapshotKey(current.projectKey, current.workItemId);
  const occurredAt = input.occurredAt ?? current.updatedAt ?? new Date().toISOString();
  // Webhook projections can omit fields present in a poll of the very same revision.
  // A digest identifies a state, not an occurrence, so an unversioned poll that
  // returns to an earlier state would reuse an ID EventService already stored.
  // The committed generation keeps retries stable and new transitions distinct.
  const unversionedPoll = source === 'poll' && !current.updatedAt;
  const requestId =
    !current.updatedAt && input.explicitEventId
      ? input.explicitEventId
      : 'fp:' +
        createHash('sha256')
          .update(
            JSON.stringify([
              current.projectKey,
              current.workItemId,
              current.updatedAt ?? current.digest,
              ...(unversionedPoll ? [input.generation ?? 0] : []),
            ]),
          )
          .digest('hex');

  return {
    request_id: requestId,
    timestamp: occurredAt,
    client: {
      os: 'cloud',
      app: 'feishu-project.work_items',
      detail: {
        source_conversation_id: sourceConversationId,
        source_conversation: {
          kind: 'work_item',
          id: sourceConversationId,
          name: current.title,
        },
        project_key: current.projectKey,
        work_item_id: current.workItemId,
        work_item_type: current.workItemType ?? 'work_item',
        ...(current.url ? { url: current.url } : {}),
      },
    },
    decision_preview: {
      body: {
        title: `[飞书项目] ${current.title}`,
        summary,
      },
    },
    body: JSON.parse(
      JSON.stringify({
        title: current.title,
        summary,
        changes: [...changes],
        workItem: current,
        ...(previous ? { previous } : {}),
      }),
    ) as Event['body'],
    context: {
      projectKey: current.projectKey,
      source,
      ...(watchedLabel ? { watchedLabel } : {}),
    },
  };
}

/**
 * Compares fetched work items for one watched space against the saved checkpoint.
 * First sync for a space establishes a quiet baseline without flooding backlog events.
 */
export function diffSpaceSnapshots(input: {
  checkpoint: FeishuProjectCheckpoint;
  projectKey: string;
  watchedLabel?: string;
  filter?: string;
  items: readonly WorkItemSnapshot[];
}): { events: Event[]; nextCheckpoint: FeishuProjectCheckpoint; baselineEstablished: boolean } {
  const { checkpoint, projectKey, watchedLabel, items } = input;
  const initialized =
    checkpoint.initializedSpaces[projectKey] === true &&
    input.filter === checkpoint.filters?.[projectKey];
  const nextSnapshots: Record<string, WorkItemSnapshot> = { ...checkpoint.snapshots };
  for (const [key, item] of Object.entries(nextSnapshots)) {
    if (item.projectKey === projectKey) delete nextSnapshots[key];
  }
  // Counters survive an item leaving the space, so returning to a state that was
  // already reported cannot reuse its ID.
  const generations: Record<string, number> = { ...(checkpoint.generations ?? {}) };
  const events: Event[] = [];

  for (const item of items) {
    const key = snapshotKey(item.projectKey, item.workItemId);
    const previous = checkpoint.snapshots[key];
    nextSnapshots[key] = item;
    if (!initialized) continue;

    const { kinds, summaryParts } = detectChanges(previous, item);
    if (kinds.length === 0) continue;
    // The counter only takes effect once nextCheckpoint is committed, so a retry
    // before that commit recomputes the same occurrence ID.
    const generation = (checkpoint.generations?.[key] ?? 0) + 1;
    generations[key] = generation;
    events.push(
      buildWorkItemEvent({
        current: item,
        ...(previous ? { previous } : {}),
        changes: kinds,
        summary: summaryParts.join(' | '),
        source: 'poll',
        generation,
        ...(watchedLabel ? { watchedLabel } : {}),
      }),
    );
  }

  return {
    events,
    baselineEstablished: !initialized,
    nextCheckpoint: {
      version: 1,
      ...(input.filter ? { filters: { ...checkpoint.filters, [projectKey]: input.filter } } : {}),
      initializedSpaces: {
        ...checkpoint.initializedSpaces,
        [projectKey]: true,
      },
      snapshots: nextSnapshots,
      generations,
    },
  };
}
