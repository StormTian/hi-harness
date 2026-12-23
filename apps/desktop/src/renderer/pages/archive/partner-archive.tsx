import { FeedbackToast } from '../../ui/result-toast.js';
import { useEffect, useId, useRef, useState } from 'react';
import { Input } from '@heroui/react/input';
import { TextArea } from '@heroui/react/textarea';
import type { AgentView } from '@hi-harness/contracts';
import { userMemoryTemplate } from '@hi-harness/prompts/user-memory';
import { archiveDocumentContent } from './archive-document-content.js';
import { client } from '../../host/chat-client.js';
import { Icon, IconButton } from '../../ui/components.js';
import { desktopAgentName, t } from '../../i18n/locale.js';
import { MemoryDialog, MemoryDetail, MemoryLibraryDialog } from '../memory/memory-page.js';
import { MessageMarkdown } from '../chat/messages/message-markdown.js';
import { useCompanionAppearance } from '../pets/pet-avatar.js';
import { PetPreview } from '../pets/pet-preview.js';
import { petText } from '../pets/pet-text.js';
import { SettingsFormDialog } from '../settings/settings-form-dialog.js';
import { SettingsFormLabel } from '../settings/settings-form-row.js';
import './partner-archive.css';

type MemoryFile = 'agent' | 'user';
type Detail = 'appearance';

export function PartnerArchive({
  agent,
  onRename,
  onDiscuss,
  onClose,
  onManageAppearance,
  initiallyManage,
}: {
  agent: AgentView;
  onRename(name: string): Promise<void>;
  onDiscuss(text: string): void;
  onClose(): void;
  onManageAppearance(): void;
  initiallyManage: boolean;
}) {
  const agentName = desktopAgentName(agent);
  const [detail, setDetail] = useState<Detail>();
  const [libraryOpen, setLibraryOpen] = useState(initiallyManage);
  const memoryButton = useRef<HTMLButtonElement>(null);
  const appearanceButton = useRef<HTMLButtonElement>(null);
  const backButton = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (detail) backButton.current?.focus();
  }, [detail]);

  function back() {
    setDetail(undefined);
    requestAnimationFrame(() => appearanceButton.current?.focus());
  }

  const title = t('desktop.chat.partnerAppearance');

  return (
    <div className="partner-archive">
      <div className="archive-groups" hidden={detail !== undefined}>
        <div className="archive-card">
          <button
            type="button"
            className="archive-row"
            aria-label={t('desktop.memory.title')}
            aria-haspopup="dialog"
            ref={memoryButton}
            onClick={() => setLibraryOpen(true)}
          >
            <span className="archive-row-copy">
              <SettingsFormLabel>{t('desktop.memory.title')}</SettingsFormLabel>
              <small>{t('desktop.chat.archiveMemoryHint')}</small>
            </span>
            <Icon name="chevron" />
          </button>
        </div>
        <div className="archive-card">
          <ArchiveName agentName={agentName} onRename={onRename} />
          <button
            ref={appearanceButton}
            type="button"
            className="archive-row"
            onClick={() => setDetail('appearance')}
          >
            <SettingsFormLabel>{t('desktop.chat.partnerAppearance')}</SettingsFormLabel>
            <Icon name="chevron" />
          </button>
        </div>
        <div className="archive-card">
          <ArchiveDocument
            file="agent"
            title={t('settings.memory.agentTitle', { agent: agentName })}
            onDiscuss={onDiscuss}
          />
          <ArchiveDocument
            file="user"
            title={t('settings.memory.userTitle', { agent: agentName })}
            onDiscuss={onDiscuss}
            refresh={libraryOpen}
          />
        </div>
      </div>
      {detail && (
        <section className="archive-detail" aria-label={title}>
          <header className="archive-detail-nav">
            <button
              type="button"
              className="icon-button"
              ref={backButton}
              aria-label={t('settings.detail.back')}
              onClick={back}
            >
              <Icon name="back" />
            </button>
            <h2>{title}</h2>
            <IconButton label={t('desktop.chat.close')} icon="close" onClick={onClose} />
          </header>
          <ArchiveAppearance onManage={onManageAppearance} />
        </section>
      )}
      {libraryOpen && (
        <MemoryLibraryDialog
          agentName={agentName}
          trigger={memoryButton.current}
          onClose={() => {
            setLibraryOpen(false);
            requestAnimationFrame(() => memoryButton.current?.focus({ preventScroll: true }));
          }}
        />
      )}
    </div>
  );
}

function ArchiveName({
  agentName,
  onRename,
}: {
  agentName: string;
  onRename(name: string): Promise<void>;
}) {
  const [draft, setDraft] = useState<string | null>(null);
  const [error, setError] = useState(false);
  const [editing, setEditing] = useState(false);
  const editor = useRef<HTMLInputElement>(null);
  const editButton = useRef<HTMLButtonElement>(null);
  const errorId = useId();
  const composing = useRef(false);
  const focused = useRef(false);
  const pending = useRef<{ timer: ReturnType<typeof setTimeout>; save(): void } | undefined>(
    undefined,
  );
  const latest = useRef(0);

  function flush() {
    const next = pending.current;
    if (!next) return;
    clearTimeout(next.timer);
    pending.current = undefined;
    next.save();
  }
  useEffect(() => flush, []);
  useEffect(() => {
    if (editing) editor.current?.focus();
  }, [editing]);

  function schedule(value: string) {
    if (pending.current) clearTimeout(pending.current.timer);
    pending.current = undefined;
    const version = ++latest.current;
    setError(false);
    const name = value.trim();
    if (!name || composing.current) return;
    function save() {
      void onRename(name).then(
        () => {
          if (version === latest.current && !focused.current)
            setDraft((current) => (current?.trim() === name ? null : current));
        },
        () => {
          if (version === latest.current) setError(true);
        },
      );
    }
    pending.current = { timer: setTimeout(flush, 350), save };
  }

  function finish(value: string) {
    if (!focused.current) return;
    const name = value.trim();
    const wasComposing = composing.current;
    composing.current = false;
    focused.current = false;
    setEditing(false);
    if (!name || name === agentName) setDraft(null);
    else if (wasComposing || error) schedule(value);
    flush();
  }

  function cancel() {
    if (pending.current) clearTimeout(pending.current.timer);
    pending.current = undefined;
    latest.current += 1;
    composing.current = false;
    focused.current = false;
    setEditing(false);
    setDraft(null);
    setError(false);
  }

  return (
    <div>
      {editing ? (
        <div className="archive-row archive-name-row">
          <SettingsFormLabel>{t('desktop.chat.partnerName')}</SettingsFormLabel>
          <Input
            variant="secondary"
            ref={editor}
            type="text"
            maxLength={120}
            value={draft ?? agentName}
            aria-label={t('desktop.chat.editPartnerName')}
            aria-describedby={error ? errorId : undefined}
            onFocus={(event) => {
              focused.current = true;
              event.currentTarget.select();
            }}
            onChange={(event) => {
              const value = event.currentTarget.value;
              setDraft(value);
              schedule(value);
            }}
            onCompositionStart={() => {
              composing.current = true;
              if (pending.current) {
                clearTimeout(pending.current.timer);
                pending.current = undefined;
              }
            }}
            onCompositionEnd={(event) => {
              composing.current = false;
              schedule(event.currentTarget.value);
            }}
            onBlur={(event) => finish(event.currentTarget.value)}
            onKeyDown={(event) => {
              if (event.key === 'Escape') event.stopPropagation();
              if (event.nativeEvent.isComposing || composing.current) return;
              if (event.key === 'Escape') cancel();
              else if (event.key === 'Enter') finish(event.currentTarget.value);
              else return;
              event.preventDefault();
              requestAnimationFrame(() => editButton.current?.focus({ preventScroll: true }));
            }}
          />
        </div>
      ) : (
        <button
          ref={editButton}
          type="button"
          className="archive-row archive-name-row"
          aria-label={`${t('desktop.chat.editPartnerName')} ${draft ?? agentName}`}
          aria-describedby={error ? errorId : undefined}
          onClick={() => setEditing(true)}
        >
          <SettingsFormLabel>{t('desktop.chat.partnerName')}</SettingsFormLabel>
          <span className="archive-field-value">
            <span>{draft ?? agentName}</span>
          </span>
        </button>
      )}
      {error && (
        <FeedbackToast tone="danger" id={errorId}>
          {t('settings.accounts.couldNotSaveTheName')}
        </FeedbackToast>
      )}
    </div>
  );
}

function ArchiveAppearance({ onManage }: { onManage(): void }) {
  const appearance = useCompanionAppearance();
  const [failedSource, setFailedSource] = useState('');
  return appearance ? (
    <div className="archive-card archive-appearance">
      <div className="archive-heading">
        <div>
          <h3>{petText(appearance.item).name}</h3>
          <span>{t('settings.pets.currentlyInUse')}</span>
        </div>
        <button type="button" className="archive-change-appearance" onClick={onManage}>
          {t('desktop.chat.changeAppearance')}
          <Icon name="chevron" />
        </button>
      </div>
      <PetPreview
        compact
        key={appearance.source}
        item={appearance.item}
        source={appearance.source}
        onError={() => setFailedSource(appearance.source)}
      />
      {failedSource === appearance.source && (
        <FeedbackToast tone="danger">{t('settings.pets.couldNotLoadThePreview')}</FeedbackToast>
      )}
    </div>
  ) : (
    <p role="status">{t('settings.pets.loadingInstalledPets')}</p>
  );
}

function ArchiveDocument({
  file,
  title,
  onDiscuss,
  refresh,
}: {
  file: MemoryFile;
  title: string;
  onDiscuss(text: string): void;
  refresh?: boolean;
}) {
  const [doc, setDoc] = useState<Awaited<ReturnType<typeof client.memory>>>();
  const [unavailable, setUnavailable] = useState(false);
  const [editing, setEditing] = useState(false);
  useEffect(() => {
    if (refresh) return;
    let active = true;
    void client.memory(file).then(
      (value) => {
        if (!active) return;
        setDoc(value);
        setUnavailable(false);
      },
      () => {
        if (active) setUnavailable(true);
      },
    );
    return () => {
      active = false;
    };
  }, [file, refresh]);

  const { summary } = archiveDocumentContent(file, doc?.text ?? '', userMemoryTemplate);
  const status = t(
    unavailable
      ? 'settings.memory.unavailable'
      : doc
        ? 'settings.memory.empty'
        : 'settings.memory.loading',
  );

  return (
    <section className="archive-document">
      <button
        type="button"
        className="archive-row"
        aria-label={t('desktop.chat.editArchiveDocument', { title })}
        aria-haspopup="dialog"
        disabled={!doc}
        onClick={() => setEditing(true)}
      >
        <SettingsFormLabel className="archive-document-title">{title}</SettingsFormLabel>
        <span className="archive-field-value">
          <small>{summary || status}</small>
        </span>
      </button>
      {editing && doc && (
        <ArchiveDocumentEditor
          file={file}
          title={title}
          doc={doc}
          onDiscuss={() =>
            onDiscuss(
              t('desktop.chat.archiveDiscussionDraft', {
                file: file === 'agent' ? 'AGENT.md' : 'USER.md',
              }),
            )
          }
          onDocumentChange={(updated) => setDoc((previous) => ({ ...previous, ...updated }))}
          onClose={() => setEditing(false)}
        />
      )}
    </section>
  );
}

function ArchiveDocumentEditor({
  file,
  title,
  doc,
  onDiscuss,
  onDocumentChange,
  onClose,
}: {
  file: MemoryFile;
  title: string;
  doc: Awaited<ReturnType<typeof client.memory>>;
  onDiscuss(): void;
  onDocumentChange(doc: Awaited<ReturnType<typeof client.memory>>): void;
  onClose(): void;
}) {
  const { manual, managed, preferences } = archiveDocumentContent(
    file,
    doc.text,
    userMemoryTemplate,
  );
  const [draft, setDraft] = useState<{
    text: string;
    base: string;
    original: string;
    managed?: string | undefined;
    replacesNewerText?: boolean;
  }>({ text: manual, base: doc.text, original: manual, managed });
  const [error, setError] = useState<
    'settings.memory.saveFailed' | 'settings.memory.saveConflict' | 'settings.memory.reloadFailed'
  >();
  const [busy, setBusy] = useState(false);
  const [selection, setSelection] = useState<{
    entry: Awaited<ReturnType<typeof client.memoryEntry>>;
    trigger: HTMLButtonElement;
    edit: boolean;
  }>();
  const [entryBusy, setEntryBusy] = useState(false);
  function closeEntry() {
    if (!entryBusy) setSelection(undefined);
  }
  const [entryError, setEntryError] = useState(false);
  async function openEntry(memoryId: string, trigger: HTMLButtonElement, edit: boolean) {
    setBusy(true);
    setEntryError(false);
    try {
      const entry = await client.memoryEntry(memoryId);
      if (!entry.review?.promoted) throw new Error('conflict');
      setSelection({ entry, trigger, edit });
    } catch {
      setEntryError(true);
    } finally {
      setBusy(false);
    }
  }
  const editor = useRef<HTMLTextAreaElement>(null);
  const errorId = useId();

  const needsReload = error !== undefined && error !== 'settings.memory.saveFailed';
  const dirty = draft.text !== draft.original;
  const canSave = !busy && !needsReload && dirty;

  const reloadLatest = async () => {
    setEntryError(false);
    setBusy(true);
    try {
      const latest = await client.memory(file);
      const updated = archiveDocumentContent(file, latest.text, userMemoryTemplate);
      setDraft({
        text: dirty ? draft.text : updated.manual,
        base: latest.text,
        original: updated.manual,
        managed: updated.managed,
        replacesNewerText:
          dirty && (updated.manual !== draft.original || Boolean(draft.replacesNewerText)),
      });
      onDocumentChange(latest);
      setError(undefined);
      editor.current?.focus({ preventScroll: true });
    } catch {
      setError('settings.memory.reloadFailed');
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <SettingsFormDialog
        className="archive-editor-dialog"
        title={t('desktop.chat.editArchiveDocument', { title })}
        leadingAction={
          <button
            type="button"
            className="pill archive-discuss"
            disabled={busy || dirty}
            onClick={() => {
              onClose();
              onDiscuss();
            }}
          >
            <Icon name="chat" />
            {t('desktop.chat.discussArchiveSection')}
          </button>
        }
        busy={busy}
        submitDisabled={!canSave}
        submitLabel={t(
          draft.replacesNewerText && dirty ? 'settings.memory.saveDraft' : 'settings.memory.save',
        )}
        onClose={onClose}
        onSubmit={async () => {
          if (!canSave) return;
          setError(undefined);
          setBusy(true);
          try {
            const updated = await client.saveMemory(
              file,
              draft.managed
                ? [draft.text.trimEnd(), draft.managed].filter(Boolean).join('\n\n') + '\n'
                : draft.text,
              draft.base,
            );
            onDocumentChange(updated);
            onClose();
          } catch (cause) {
            setError(
              cause instanceof Error && cause.message === 'conflict'
                ? 'settings.memory.saveConflict'
                : 'settings.memory.saveFailed',
            );
          } finally {
            setBusy(false);
          }
        }}
      >
        {preferences && (
          <section className="archive-preferences">
            <SettingsFormLabel>{t('desktop.chat.archiveLearnedPreferences')}</SettingsFormLabel>
            {doc.profileEntries?.length ? (
              doc.profileEntries.map(({ memoryId, title, summary }) => (
                <div key={memoryId} className="archive-preference">
                  <button
                    type="button"
                    disabled={busy}
                    onClick={(event) => void openEntry(memoryId, event.currentTarget, false)}
                  >
                    <strong>{title}</strong>
                    <span>{summary}</span>
                  </button>
                  <button
                    type="button"
                    className="pill"
                    disabled={busy}
                    aria-label={t('desktop.memory.editAction') + ' ' + title}
                    onClick={(event) => void openEntry(memoryId, event.currentTarget, true)}
                  >
                    {t('desktop.memory.editAction')}
                  </button>
                </div>
              ))
            ) : (
              <MessageMarkdown text={preferences} />
            )}
            {(entryError || !doc.profileEntries?.length) && (
              <div role="alert">
                {t('settings.memory.unavailable')}
                <button type="button" className="pill" disabled={busy} onClick={reloadLatest}>
                  {t('settings.memory.reloadLatest')}
                </button>
              </div>
            )}
          </section>
        )}
        <label className="settings-form-field">
          {file === 'user' && t('desktop.chat.editManualProfile')}
          <TextArea
            variant="secondary"
            className="archive-edit-text"
            rows={preferences ? 4 : 12}
            placeholder={file === 'user' ? t('desktop.chat.manualProfileHint') : undefined}
            aria-label={title}
            aria-describedby={error ? errorId : undefined}
            ref={editor}
            maxLength={8000}
            readOnly={busy}
            value={draft.text}
            onChange={(event) => {
              setDraft({ ...draft, text: event.target.value });
              if (error === 'settings.memory.saveFailed') setError(undefined);
            }}
          />
        </label>
        {doc.configuredSoul && (
          <details className="archive-reading ui-disclosure">
            <summary>{t('desktop.chat.configuredSoul')}</summary>
            <MessageMarkdown text={doc.configuredSoul} />
          </details>
        )}
        {error && (
          <FeedbackToast tone="danger" id={errorId}>
            {t(error)}
          </FeedbackToast>
        )}
        {needsReload && (
          <button type="button" className="pill" disabled={busy} onClick={reloadLatest}>
            {t('settings.memory.reloadLatest')}
          </button>
        )}
      </SettingsFormDialog>
      {selection && (
        <MemoryDialog
          className="memory-dialog memory-entry-dialog"
          label={selection.entry.title}
          trigger={selection.trigger}
          onClose={closeEntry}
        >
          <MemoryDetail
            entry={selection.entry}
            initiallyEditing={selection.edit}
            onBusyChange={setEntryBusy}
            onClose={closeEntry}
            onChanged={() => {
              setEntryBusy(false);
              setSelection(undefined);
              void reloadLatest();
            }}
          />
        </MemoryDialog>
      )}
    </>
  );
}
