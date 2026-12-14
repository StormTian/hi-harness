import type { createChatClient } from '@hi-harness/client-sdk';
import type { ChatProfile, SidechatWorkspace } from '@hi-harness/contracts';

/** Only the lookups a create-time readiness check needs. */
export type ReadinessClient = Pick<
  ReturnType<typeof createChatClient>,
  'profiles' | 'harnessInstallation' | 'models'
>;

export type RuntimeStatus = 'loading' | 'error' | 'loaded';

const piModelLookupLimitMs = 3_000;

async function piHasUsableModel(client: ReadinessClient, profileId: string) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('Pi model catalog timed out')), piModelLookupLimitMs);
  });
  try {
    const models = await Promise.race([client.models(profileId), limit]);
    return models.some((model) => model.available !== false);
  } finally {
    clearTimeout(timer);
  }
}

export function isSidechatModelRequired(error: unknown) {
  return (
    error instanceof Error &&
    (error.message === 'sidechat_model_required' ||
      ('code' in error && error.code === 'sidechat_model_required'))
  );
}

/**
 * OpenClaw side chats depend on the live Gateway: creating a session needs `sessions.create`
 * with `operator.write`, continuing needs session resume, and the first turn needs `chat.send`
 * with observable `chat` events. A connected (ready) Gateway can still lack any of these, so
 * readiness alone must not offer it. The other runtimes report these as supported whenever they
 * are ready in their side chat configuration.
 */
function sidechatCapable(profile: ChatProfile): boolean {
  if (profile.kind !== 'openclaw') return true;
  const capabilities = profile.capabilities;
  const actions = capabilities?.actions;
  return (
    actions?.createConversation?.available === true &&
    actions?.continueConversation?.available === true &&
    capabilities?.supportsTurnStart === true
  );
}

export type ReadySidechatSources = {
  sources: SidechatWorkspace['sources'];
  /**
   * Some registered profile is installed/connected (availability ready), whether or not it can
   * start a side chat. Separates "nothing is installed" from "installed but unusable for side
   * chats" when the picker is empty; pre-registered default profiles alone must not count.
   */
  anyAvailable: boolean;
  /** Pi is installed but has no usable model configured, so a new chat cannot start on it. */
  needsPiModel: boolean;
};

export async function readySidechatSources(
  client: ReadinessClient,
  sources: SidechatWorkspace['sources'],
): Promise<ReadySidechatSources> {
  const kinds = [...new Set(sources.map((source) => source.kind))];
  const results = await Promise.allSettled(
    kinds.map(async (kind) => {
      if (kind === 'pi') {
        // A cached connection can outlive the Pi CLI. Older hosts may omit this API.
        const status = await client.harnessInstallation('pi').catch((error: unknown) => {
          if (error instanceof Error && error.message === 'not_found') return undefined;
          throw error;
        });
        if (status?.pi === false) return [];
      }
      return client.profiles(kind);
    }),
  );

  // Keep every runtime whose lookup succeeded, even when a sibling lookup failed.
  const profiles = results.flatMap((result) => (result.status === 'fulfilled' ? result.value : []));
  const anyAvailable = profiles.some((profile) => profile.availability === 'ready');
  const readyIds = new Set(
    profiles
      .filter((profile) => profile.availability === 'ready' && sidechatCapable(profile))
      .map((profile) => profile.profileId),
  );
  const candidates = sources.filter((source) => readyIds.has(source.profileId));
  const modelChecks = await Promise.allSettled(
    candidates.map(async (source) => {
      // Pi can pass its CLI probe with a temporary model, but a new chat needs a configured one.
      const needsPiModel =
        source.kind === 'pi' && !(await piHasUsableModel(client, source.profileId));
      return { source, needsPiModel };
    }),
  );
  const ready = modelChecks.flatMap((result) =>
    result.status === 'fulfilled' && !result.value.needsPiModel ? [result.value.source] : [],
  );

  // With no ready runtime, a failed lookup means the result is unknown, so surface it for
  // Retry. Only when every check succeeded do we know nothing is ready, so show Configure.
  const failed = [...results, ...modelChecks].find((result) => result.status === 'rejected');
  if (ready.length === 0 && failed) throw failed.reason;

  return {
    sources: ready,
    anyAvailable,
    needsPiModel: modelChecks.some(
      (result) => result.status === 'fulfilled' && result.value.needsPiModel,
    ),
  };
}

/** Only the writes a new sidechat draft needs. */
export type DraftClient = Pick<
  ReturnType<typeof createChatClient>,
  'createHistoryDraft' | 'selectRuntime'
>;

/**
 * Creates the draft on the runtime the user picked and lets that runtime resolve its model, so
 * the composer shows the model the first turn will use instead of an empty selection.
 */
export async function createSidechatDraft(
  client: DraftClient,
  profileId: string,
  clientConversationId: string,
) {
  const draft = await client.createHistoryDraft(profileId, clientConversationId);
  // A draft may already carry a model, for example when Pi copied the current selection.
  if (draft.model) return draft;
  try {
    return await client.selectRuntime(draft.conversationId, { profileId });
  } catch {
    // Keep the draft: the service resolves the same default again when the first turn starts.
    return draft;
  }
}

/** Orders the picker by harness name, keeps the selection valid, and enables Create. */
export function sidechatCreateSources(
  sources: SidechatWorkspace['sources'],
  runtimeStatus: RuntimeStatus,
  chosenProfileId?: string,
) {
  // Only ready runtimes reach the picker. Name order keeps the default stable across machines
  // instead of following the host's profile registration order.
  const ordered = [...sources].sort(
    (left, right) =>
      left.kind.localeCompare(right.kind) || left.profileId.localeCompare(right.profileId),
  );
  const profileId = ordered.some((source) => source.profileId === chosenProfileId)
    ? (chosenProfileId as string)
    : (ordered[0]?.profileId ?? '');
  return {
    sources: ordered,
    profileId,
    canCreateChat: runtimeStatus === 'loaded' && Boolean(profileId),
  };
}
