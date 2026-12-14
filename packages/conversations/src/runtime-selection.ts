import type {
  ConversationView,
  JsonValue,
  RuntimeModelSelection,
  RuntimePermission,
} from '@hi-harness/contracts';
import type { StorageTransaction } from '@hi-harness/storage';

/**
 * One Runtime/permission selection per PA, with per-Goal model overrides and per-sidechat
 * selections. Frozen Run requests retain the settings under which they were prepared.
 * Legacy main settings seed the upgrade.
 */
const collection = 'conversation-runtime-selection';
const sharedCollection = 'agent-runtime-selection';
const goalModelCollection = 'goal-runtime-model';
const inactivePermissions = 'agent-inactive-runtime-permissions';

export interface RuntimeSelection {
  profileId: string;
  model?: RuntimeModelSelection;
  permission?: RuntimePermission;
}

export interface GoalModelSelection {
  profileId: string;
  model?: RuntimeModelSelection;
}

/** 当前权限随统一选择保存。切换时在同一事务中换出旧 Profile 的权限并取回新 Profile 的权限。 */
export async function selectRuntimePermission(
  tx: StorageTransaction,
  previous: ConversationView,
  profileId: string,
  requested: RuntimePermission | null | undefined,
): Promise<RuntimePermission | undefined> {
  if (previous.runtimeProfileId === profileId)
    return requested === undefined ? previous.runtimePermission : (requested ?? undefined);

  if (previous.runtimeProfileId && previous.runtimePermission) {
    const saved = await tx.get(inactivePermissions, previous.runtimeProfileId);
    await tx.put(inactivePermissions, {
      id: previous.runtimeProfileId,
      expectedRevision: saved?.revision ?? null,
      value: previous.runtimePermission,
    });
  }
  const saved = await tx.get<RuntimePermission>(inactivePermissions, profileId);
  if (saved) await tx.delete(inactivePermissions, profileId);
  return requested === undefined ? saved?.value : (requested ?? undefined);
}

/** Copy a saved choice only when creating a new sidechat. */
export async function initialSidechatPermission(
  tx: StorageTransaction,
  profileId: string,
  main?: ConversationView,
): Promise<RuntimePermission | undefined> {
  const current = await readAgentRuntimeSelection(tx, main);
  if (current?.profileId === profileId) return current.permission;
  return (await tx.get<RuntimePermission>(inactivePermissions, profileId))?.value;
}

export async function readRuntimeSelection(
  tx: StorageTransaction,
  conversationId: string,
): Promise<RuntimeSelection | undefined> {
  return (await tx.get<RuntimeSelection>(collection, conversationId))?.value;
}

export async function readGoalModelSelection(
  tx: StorageTransaction,
  conversationId: string,
): Promise<GoalModelSelection | undefined> {
  return (await tx.get<GoalModelSelection>(goalModelCollection, conversationId))?.value;
}

export async function writeGoalModelSelection(
  tx: StorageTransaction,
  conversationId: string,
  selection: GoalModelSelection,
): Promise<void> {
  const current = await tx.get<GoalModelSelection>(goalModelCollection, conversationId);
  await tx.put(goalModelCollection, {
    id: conversationId,
    expectedRevision: current?.revision ?? null,
    value: selection as unknown as JsonValue,
  });
}

export async function deleteGoalModelSelection(
  tx: StorageTransaction,
  conversationId: string,
): Promise<void> {
  if (await tx.get(goalModelCollection, conversationId))
    await tx.delete(goalModelCollection, conversationId);
}

/** Snapshot the current main-chat model (including runtime default) when a Goal conversation is first created. */
export async function seedGoalModelSelection(
  tx: StorageTransaction,
  conversationId: string,
  main?: ConversationView,
): Promise<void> {
  const current = await readAgentRuntimeSelection(tx, main);
  if (!current) return;
  await writeGoalModelSelection(tx, conversationId, {
    profileId: current.profileId,
    ...(current.model ? { model: structuredClone(current.model) } : {}),
  });
}

export async function readAgentRuntimeSelection(
  tx: StorageTransaction,
  main?: ConversationView,
): Promise<RuntimeSelection | undefined> {
  const shared = await tx.get<RuntimeSelection>(sharedCollection, 'default');
  if (shared || !main) return shared?.value;
  const legacy = await readRuntimeSelection(tx, main.conversationId);
  if (legacy || !main.runtimeProfileId) return legacy;
  return {
    profileId: main.runtimeProfileId,
    ...(main.runtimeModel ? { model: main.runtimeModel } : {}),
    ...(main.runtimePermission ? { permission: main.runtimePermission } : {}),
  };
}

/** The view as callers know it: the stored selection wins over fields left on an older view. */
export async function withRuntimeSelection(
  tx: StorageTransaction,
  view: ConversationView,
  main?: ConversationView,
): Promise<ConversationView> {
  if (view.purpose === 'history') {
    const selection = await readRuntimeSelection(tx, view.conversationId);
    return {
      ...view,
      runtimeProfileId: (view.historySession?.profileId ?? view.runtimeProfileId)!,
      ...(selection?.model ? { runtimeModel: selection.model } : {}),
      ...(selection?.permission ? { runtimePermission: selection.permission } : {}),
    };
  }
  const selection = await readAgentRuntimeSelection(tx, main ?? view);
  const { runtimeProfileId: _p, runtimeModel: _m, runtimePermission: _l, ...rest } = view;
  if (!selection) return rest;
  const goalSelection =
    view.purpose === 'goal' ? await readGoalModelSelection(tx, view.conversationId) : undefined;
  const model =
    goalSelection && goalSelection.profileId === selection.profileId
      ? goalSelection.model
      : selection.model;
  return {
    ...rest,
    runtimeProfileId: selection.profileId,
    ...(model ? { runtimeModel: model } : {}),
    ...(selection.permission ? { runtimePermission: selection.permission } : {}),
  };
}

export async function writeRuntimeSelection(
  tx: StorageTransaction,
  selection: RuntimeSelection,
  conversationId?: string,
): Promise<void> {
  if (conversationId) {
    const current = await tx.get<RuntimeSelection>(collection, conversationId);
    await tx.put(collection, {
      id: conversationId,
      expectedRevision: current?.revision ?? null,
      value: selection as unknown as JsonValue,
    });
    return;
  }
  const current = await tx.get(sharedCollection, 'default');
  await tx.put(sharedCollection, {
    id: 'default',
    expectedRevision: current?.revision ?? null,
    value: selection as unknown as JsonValue,
  });
}
