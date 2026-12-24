import type {
  ConversationView,
  JsonValue,
  RuntimeModelSelection,
  RuntimePermission,
} from '@hi-harness/contracts';
import type { StorageTransaction } from '@hi-harness/storage';

// Main owns the PA default. Only an explicit choice creates a Goal override.
const collection = 'conversation-runtime-selection';
const sharedCollection = 'agent-runtime-selection';
const goalModelCollection = 'goal-runtime-model';
const inactivePermissions = 'agent-inactive-runtime-permissions';

export interface RuntimeSelection {
  profileId: string;
  model?: RuntimeModelSelection;
  permission?: RuntimePermission;
}

type GoalModelSelection = Pick<RuntimeSelection, 'profileId' | 'model'>;

/** 当前权限随统一选择保存。切换时在同一事务中换出旧 Profile 的权限并取回新 Profile 的权限。 */
export async function selectRuntimePermission(
  tx: StorageTransaction,
  previous: ConversationView,
  profileId: string,
  requested: RuntimePermission | null | undefined,
): Promise<RuntimePermission | undefined> {
  if (previous.runtimeProfileId === profileId)
    return requested === undefined ? previous.runtimePermission : (requested ?? undefined);

  const independent = previous.purpose === 'goal' || previous.purpose === 'history';
  const store =
    previous.purpose === 'history'
      ? 'sidechat-inactive-runtime-permissions'
      : independent
        ? 'goal-inactive-runtime-permissions'
        : inactivePermissions;
  const key = (id: string) => (independent ? JSON.stringify([previous.conversationId, id]) : id);
  if (previous.runtimeProfileId && previous.runtimePermission) {
    const saved = await tx.get(store, key(previous.runtimeProfileId));
    await tx.put(store, {
      id: key(previous.runtimeProfileId),
      expectedRevision: saved?.revision ?? null,
      value: previous.runtimePermission,
    });
  }
  const saved = await tx.get<RuntimePermission>(store, key(profileId));
  if (saved) await tx.delete(store, key(profileId));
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
  const { runtimeProfileId: _p, runtimeModel: _m, runtimePermission: _l, ...rest } = view;
  const independent =
    view.purpose === 'goal' || view.purpose === 'history'
      ? await readRuntimeSelection(tx, view.conversationId)
      : undefined;
  if (view.purpose === 'history') {
    const selection = independent;
    return {
      ...(selection ? rest : view),
      runtimeProfileId: (selection?.profileId ??
        view.historySession?.profileId ??
        view.runtimeProfileId)!,
      ...(selection?.model ? { runtimeModel: selection.model } : {}),
      ...(selection?.permission ? { runtimePermission: selection.permission } : {}),
    };
  }
  const selection = independent ?? (await readAgentRuntimeSelection(tx, main ?? view));
  if (!selection) return rest;
  const goalSelection =
    view.purpose === 'goal' && !independent
      ? await readGoalModelSelection(tx, view.conversationId)
      : undefined;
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
