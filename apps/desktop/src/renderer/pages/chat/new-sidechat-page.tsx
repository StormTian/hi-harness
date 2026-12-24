import { useEffect, useMemo, useRef, useState, type FormEvent, type KeyboardEvent } from 'react';
import { CHAT_ATTACHMENT_MAX_PER_MESSAGE } from '@hi-harness/contracts/chat-attachment';
import type { createChatClient } from '@hi-harness/client-sdk';
import type {
  ChatProfile,
  ChatSnapshot,
  RuntimeModelSelection,
  SidechatWorkspace,
} from '@hi-harness/contracts';
import { ModelPicker, type ExecutionSelectionPatch } from '../models/model-picker.js';
import { useModelFavorites } from '../models/model-favorites.js';
import { useRuntimeCatalogs } from '../models/use-runtime-catalogs.js';
import { Icon } from '../../ui/components.js';
import { projectMonogram, projectTone } from './project-picker.js';
import { t } from '../../i18n/locale.js';
import type { NavigationIntentGuard } from './conversation-search.js';
import { AttachmentDrafts } from './attachment-drafts.js';
import {
  attachmentMarkdown,
  chooseChatFiles,
  savePastedFiles,
  type Attachment,
} from './attachments.js';
import './attachments.css';
import './new-sidechat-page.css';

type Client = ReturnType<typeof createChatClient>;

export function NewSidechatPage({
  client,
  navigationGuard,
  scopeKey,
  agentName,
  projectId,
  projectName,
  sources,
  harnessRevision,
  modelSettingsRevision,
  onCreated,
  onClearProject,
  onOpenSettings,
}: {
  client: Client;
  navigationGuard: NavigationIntentGuard;
  scopeKey: string;
  agentName: string;
  projectId?: string | null | undefined;
  projectName?: string | undefined;
  sources: SidechatWorkspace['sources'];
  harnessRevision: number;
  modelSettingsRevision: number;
  onCreated(snapshot: ChatSnapshot): void;
  onClearProject(): void;
  onOpenSettings(page: 'runtime' | 'models'): void;
}) {
  const ordered = useMemo(
    () =>
      [...sources].sort((a, b) => {
        if (a.kind === 'pi' && b.kind !== 'pi') return 1;
        if (b.kind === 'pi' && a.kind !== 'pi') return -1;
        return a.kind.localeCompare(b.kind) || a.profileId.localeCompare(b.profileId);
      }),
    [sources],
  );
  const [profileId, setProfileId] = useState(ordered[0]?.profileId ?? '');
  const [selectedModel, setSelectedModel] = useState<RuntimeModelSelection | undefined>(undefined);
  const [text, setText] = useState('');
  const [attachments, setAttachments] = useState<Attachment[]>([]);
  const [attachmentBusy, setAttachmentBusy] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState('');
  const pendingSubmission = useRef<
    | {
        profileId: string;
        text: string;
        clientConversationId: string;
        clientMessageId: string;
      }
    | undefined
  >(undefined);

  const favorites = useModelFavorites(scopeKey);
  const directory = useRuntimeCatalogs(client, scopeKey, harnessRevision, modelSettingsRevision, 0);

  useEffect(() => {
    void directory.loadSelectableProfiles();
  }, [directory.loadSelectableProfiles]);

  const selectableProfiles = useMemo<ChatProfile[]>(() => {
    if (directory.profiles && directory.profiles.length > 0) return directory.profiles;
    return ordered.map((s) => ({
      profileId: s.profileId,
      kind: s.kind,
      hostId: '',
      availability: 'ready',
    }));
  }, [directory.profiles, ordered]);

  const activeProfile =
    selectableProfiles.find((p) => p.profileId === profileId) ?? selectableProfiles[0];
  const activeProfileId = activeProfile?.profileId ?? '';
  const activeKind = activeProfile?.kind ?? '';

  useEffect(() => {
    if (activeProfileId) void directory.ensureCatalog(activeProfileId);
  }, [activeProfileId, directory.ensureCatalog]);

  const activeCatalog = directory.catalogs.get(activeProfileId);
  const effectiveModel = useMemo<RuntimeModelSelection | undefined>(() => {
    if (selectedModel) return selectedModel;
    const models = activeCatalog?.items;
    if (!models?.length) return undefined;
    const fallback = models.find((m) => m.available !== false) ?? models[0];
    if (!fallback) return undefined;
    return {
      id: fallback.id,
      ...(fallback.provider ? { provider: fallback.provider } : {}),
    };
  }, [activeCatalog?.items, selectedModel]);

  function handleSelectExecution(patch: ExecutionSelectionPatch) {
    pendingSubmission.current = undefined;
    setProfileId(patch.profileId);
    setSelectedModel(patch.model ?? undefined);
  }

  async function attach(files?: File[], clipboard = false) {
    if (submitting || attachmentBusy) return;
    setAttachmentBusy(true);
    setError('');
    try {
      const saved = await (files ? savePastedFiles(files, clipboard) : chooseChatFiles());
      if (saved.length) {
        const next = new Map([...attachments, ...saved].map((file) => [file.path, file]));
        if (next.size > CHAT_ATTACHMENT_MAX_PER_MESSAGE) {
          setError(t('desktop.attachments.limit'));
          return;
        }
        pendingSubmission.current = undefined;
        setAttachments([...next.values()]);
      }
    } catch {
      setError(t('desktop.chat.attachmentUnavailable'));
    } finally {
      setAttachmentBusy(false);
    }
  }

  async function submit() {
    const trimmed = text.trim();
    if ((!trimmed && !attachments.length) || submitting || attachmentBusy) return;
    const input = [trimmed, ...attachments.map(attachmentMarkdown)].filter(Boolean).join('\n\n');
    if (!activeProfileId) {
      onOpenSettings('runtime');
      return;
    }
    setSubmitting(true);
    setError('');

    // Reuse clientConversationId & clientMessageId across unconfirmed retries
    // so server-side deduplication recovers the original draft instead of creating a duplicate run.
    const existing = pendingSubmission.current;
    const submission =
      existing && existing.profileId === activeProfileId && existing.text === input
        ? existing
        : (pendingSubmission.current = {
            profileId: activeProfileId,
            text: input,
            clientConversationId: crypto.randomUUID(),
            clientMessageId: crypto.randomUUID(),
          });
    const { clientConversationId, clientMessageId } = submission;
    const intent = navigationGuard.advance();
    try {
      const draft = await client.createHistoryDraft(activeProfileId, clientConversationId);
      if (effectiveModel) {
        await client.selectRuntime(draft.conversationId, {
          profileId: activeProfileId,
          model: effectiveModel,
        });
      }
      if (projectId && !projectId.startsWith('repo:')) {
        void Promise.allSettled([
          client.manageSidechats({
            action: 'move',
            conversationId: draft.conversationId,
            folderId: projectId,
          }),
        ]);
      }
      await client.send(draft.conversationId, input, clientMessageId, { response: 'receipt' });
      pendingSubmission.current = undefined;
      window.dispatchEvent(new Event('hh-sidechats-changed'));
      const snapshot: ChatSnapshot = {
        ...draft,
        title:
          draft.title ||
          Array.from(trimmed.replace(/\s+/g, ' ') || attachments[0]?.name || '')
            .slice(0, 40)
            .join(''),
        ...(effectiveModel ? { model: effectiveModel } : {}),
        messages: draft.messages?.some((message) => message.clientMessageId === clientMessageId)
          ? draft.messages
          : [
              ...(draft.messages ?? []),
              {
                id: clientMessageId,
                clientMessageId,
                role: 'user',
                text: input,
                createdAt: new Date().toISOString(),
              },
            ],
      };
      // The send succeeded even if another destination now owns the window.
      if (navigationGuard.isCurrent(intent)) onCreated(snapshot);
      else {
        setText('');
        setAttachments([]);
        setSubmitting(false);
      }
    } catch {
      setError(t('desktop.sidechats.createUnconfirmed'));
      setSubmitting(false);
    }
  }

  function handleSubmit(event: FormEvent) {
    event.preventDefault();
    void submit();
  }

  function handleKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (
      event.key === 'Enter' &&
      !event.shiftKey &&
      !event.metaKey &&
      !event.ctrlKey &&
      !event.altKey &&
      !event.nativeEvent.isComposing
    ) {
      event.preventDefault();
      void submit();
    }
  }

  return (
    <section
      className="chat-view sidechat new-sidechat-page"
      aria-label={t('desktop.sidechats.newChat')}
    >
      <div className="chat-header-controls">
        <div className="sidechat-current-heading">
          {projectName ? (
            <>
              <span className="sidechat-breadcrumb-project">
                <span
                  className={`project-monogram tone-${projectTone(projectName)}`}
                  aria-hidden="true"
                >
                  {projectMonogram(projectName)}
                </span>
                <span>{projectName}</span>
              </span>
              <span className="sidechat-breadcrumb-sep" aria-hidden="true">
                /
              </span>
            </>
          ) : null}
          <span className="sidechat-breadcrumb-title">{t('desktop.sidechats.newChat')}</span>
        </div>
      </div>

      <div className="new-sidechat-center">
        <div className="new-sidechat-stack">
          <div className="new-sidechat-hero">
            <h1>
              {projectName
                ? t('desktop.newSidechat.heroInProject', { projectName, agentName })
                : t('desktop.newSidechat.hero', { agentName })}
            </h1>
            {projectName && (
              <button type="button" className="new-sidechat-sublink" onClick={onClearProject}>
                {t('desktop.newSidechat.withoutProject')}
              </button>
            )}
          </div>

          <form
            className="composer"
            onSubmit={handleSubmit}
            onDragOver={(event) => {
              if (event.dataTransfer.types.includes('Files')) event.preventDefault();
            }}
            onDrop={(event) => {
              if (event.dataTransfer.files.length) {
                event.preventDefault();
                void attach(Array.from(event.dataTransfer.files));
              }
            }}
          >
            <AttachmentDrafts
              attachments={attachments}
              attachmentBusy={attachmentBusy}
              disabled={submitting || attachmentBusy}
              onRemove={(path) => {
                pendingSubmission.current = undefined;
                setAttachments((items) => items.filter((item) => item.path !== path));
              }}
            />
            <div className="composer-input-row">
              <textarea
                rows={2}
                autoFocus
                disabled={submitting}
                value={text}
                placeholder={t('desktop.newSidechat.placeholder', { agentName })}
                onChange={(event) => {
                  pendingSubmission.current = undefined;
                  setText(event.target.value);
                }}
                onPaste={(event) => {
                  if (event.clipboardData.files.length) {
                    event.preventDefault();
                    void attach(Array.from(event.clipboardData.files), true);
                  }
                }}
                onKeyDown={handleKeyDown}
              />
            </div>
            <div className="composer-settings" aria-busy={submitting}>
              <button
                type="button"
                className="icon-button composer-add"
                aria-label={t('desktop.sessionReferences.upload')}
                disabled={submitting || attachmentBusy || !activeProfileId}
                onClick={() => void attach()}
              >
                <Icon name="plus" />
              </button>
              <div className="composer-primary-actions">
                <div
                  className="composer-execution"
                  role="group"
                  aria-label={t('desktop.chat.model')}
                >
                  <div className="composer-model">
                    <ModelPicker
                      profileId={activeProfileId}
                      kind={activeKind}
                      profiles={selectableProfiles}
                      catalogs={directory.catalogs}
                      directoryLoading={directory.directoryLoading}
                      directoryError={directory.directoryError}
                      loadProfiles={directory.loadSelectableProfiles}
                      loadCatalog={directory.ensureCatalog}
                      favorites={favorites}
                      scope="main"
                      label={t('desktop.chat.selectAgentModel')}
                      placeholder={t('desktop.chat.model')}
                      selected={effectiveModel}
                      disabled={submitting}
                      busy={submitting}
                      onSelectExecution={handleSelectExecution}
                      onSettings={onOpenSettings}
                    />
                  </div>
                </div>
                <button
                  type="submit"
                  className="send icon-button"
                  aria-label={t('desktop.chat.send')}
                  data-ui-tooltip={t('desktop.chat.sendEnter')}
                  disabled={
                    (!text.trim() && !attachments.length) ||
                    attachmentBusy ||
                    submitting ||
                    !activeProfileId
                  }
                >
                  <Icon name="arrow" />
                </button>
              </div>
            </div>
          </form>

          {error && (
            <p role="alert" className="new-sidechat-error">
              {error}
            </p>
          )}
        </div>
      </div>
    </section>
  );
}
