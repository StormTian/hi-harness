import { FeedbackToast } from '../../ui/result-toast.js';
import { Tabs } from '@heroui/react/tabs';
import { presentation, setupHost } from '../../app/desktop-presentation.js';
import { OverlayPresence } from '../../ui/overlay-presence.js';
import { t } from '../../i18n/locale.js';
import { LoadingLabel } from '../../ui/loading.js';
import { useEffect, useRef, useState, type DragEvent } from 'react';
import type { SkillPackage, SkillSummary } from '@hi-harness/client-sdk';
import { client } from '../../host/chat-client.js';
import { Drawer } from '../../ui/components.js';
import { UiEmptyState } from '../../ui/ui-empty-state.js';
import { UiSearchField } from '../../ui/ui-search-field.js';
import { UiSwitch } from '../../ui/ui-switch.js';

type SkillFile = { path: string; file: File };
const synced = presentation?.skillSource;
function sourceLabel(id: string) {
  if (id === 'builtin') return t('settings.skills.builtIn');
  if (id === 'workspace') return t('settings.skills.mine');
  return synced?.id === id ? synced.label : id;
}
function skillDescription(skill: SkillSummary) {
  if (skill.source === 'builtin' && skill.name === 'hh-goal')
    return t('settings.skills.goalSkillDescription');
  if (skill.source === 'builtin' && skill.name === 'hh-troubleshoot')
    return t('settings.skills.troubleshootSkillDescription');
  return skill.description;
}
const maxSkillBytes = 1024 * 1024;

async function readEntry(entry: FileSystemEntry, path: string): Promise<SkillFile[]> {
  if (entry.isFile) {
    const file = await new Promise<File>((resolve, reject) =>
      (entry as FileSystemFileEntry).file(resolve, reject),
    );
    return [{ path, file }];
  }
  const reader = (entry as FileSystemDirectoryEntry).createReader();
  const files: SkillFile[] = [];
  while (true) {
    const entries = await new Promise<FileSystemEntry[]>((resolve, reject) =>
      reader.readEntries(resolve, reject),
    );
    if (!entries.length) return files;
    for (const child of entries) {
      files.push(...(await readEntry(child, path ? `${path}/${child.name}` : child.name)));
    }
  }
}

async function readPackage(sources: SkillFile[]): Promise<SkillPackage | string> {
  const files: SkillPackage['files'] = [];
  let size = 0;
  for (const { path, file } of sources) {
    if (path.split('/').some((part) => part.startsWith('.'))) continue;
    if (!/^[\w./-]+$/.test(path))
      return t('settings.skills.fileNamesMayContainAscii', { path: path });
    const bytes = await file.arrayBuffer();
    let text: string;
    try {
      text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    } catch {
      continue;
    }
    if (text.includes('\0')) continue;
    size += file.size;
    if (size > maxSkillBytes) return t('settings.skills.skillFilesMustTotal1');
    files.push({ path, text });
  }
  if (!files.some((file) => file.path === 'SKILL.md'))
    return t('settings.skills.theFolderIsMissingSkill');
  return { files };
}

function SkillDetail({
  skill,
  busy,
  error,
  onClose,
  onDelete,
}: {
  skill: SkillSummary;
  busy: boolean;
  error: string;
  onClose(): void;
  onDelete(): void;
}) {
  const title = skill.displayName ?? skill.name;
  const [text, setText] = useState<string>();
  const [failed, setFailed] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  useEffect(() => {
    let stale = false;
    void client.skill(skill.name, skill.source).then(
      (doc) => !stale && setText(doc.text),
      () => !stale && setFailed(true),
    );
    return () => {
      stale = true;
    };
  }, [skill.name, skill.source]);
  return (
    <Drawer title={title} onClose={onClose} className="settings-document">
      <header className="memory-modal-head">
        <div>
          <small>SKILL.md · {sourceLabel(skill.source)}</small>
        </div>
        {skill.source !== 'builtin' && !confirmDelete && (
          <button
            className="pill skill-delete"
            disabled={busy}
            onClick={() => setConfirmDelete(true)}
          >
            {t('settings.skills.delete')}
          </button>
        )}
      </header>
      <div className="memory-modal-body">
        <div className="memory-doc">
          {failed ? (
            <FeedbackToast tone="danger">{t('settings.skills.couldNotLoadTheSkill')}</FeedbackToast>
          ) : text === undefined ? (
            <p role="status">
              <LoadingLabel>{t('settings.skills.loading')}</LoadingLabel>
            </p>
          ) : (
            <pre className="skill-text">{text}</pre>
          )}
        </div>
      </div>
      {(confirmDelete || error) && (
        <footer className="memory-modal-foot">
          {error && <FeedbackToast tone="danger">{error}</FeedbackToast>}
          {confirmDelete && (
            <div className="skill-delete-confirm">
              <span>{t('settings.skills.confirmNamedDeletion', { name: title })}</span>
              <button className="pill" disabled={busy} onClick={() => setConfirmDelete(false)}>
                {t('settings.skills.cancel')}
              </button>
              <button className="pill skill-delete" disabled={busy} onClick={onDelete}>
                {busy ? (
                  <LoadingLabel>{t('settings.skills.deleting')}</LoadingLabel>
                ) : (
                  t('settings.skills.confirmDeletion')
                )}
              </button>
            </div>
          )}
        </footer>
      )}
    </Drawer>
  );
}

export function SkillsPanel() {
  const [items, setItems] = useState<SkillSummary[]>();
  const [selected, setSelected] = useState<SkillSummary>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [dragging, setDragging] = useState(false);
  const [tab, setTab] = useState<SkillSummary['source']>('workspace');
  const [query, setQuery] = useState('');
  const [notice, setNotice] = useState('');
  const search = query.trim().toLowerCase();
  const shown = items
    ?.filter(
      (skill) =>
        skill.source === tab &&
        [skill.name, skill.displayName, skill.description].some((text) =>
          text?.toLowerCase().includes(search),
        ),
    )
    .sort((a, b) => Number(b.enabled) - Number(a.enabled));
  const picker = useRef<HTMLInputElement>(null);
  useEffect(() => {
    let stale = false;
    void client.skills().then(
      (result) => {
        if (stale) return;
        setItems(result.items);
        if (!result.items.some((skill) => skill.source === 'workspace')) setTab('builtin');
      },
      () => !stale && setError(t('settings.skills.couldNotLoadTheSkill2')),
    );
    return () => {
      stale = true;
    };
  }, []);
  async function refresh() {
    setItems((await client.skills()).items);
  }
  const defaultFailure = t('settings.skills.theActionIsUnconfirmedCheck');
  async function change(run: () => Promise<unknown>, failure = defaultFailure) {
    setBusy(true);
    setError('');
    try {
      await run();
    } catch (error) {
      setError(
        failure === defaultFailure && error instanceof Error && error.message
          ? error.message
          : failure,
      );
    } finally {
      try {
        await refresh();
      } catch {
        setError(t('settings.skills.couldNotRefreshSkillsCheck'));
      }
      setBusy(false);
    }
  }
  async function syncSkills() {
    if (busy || !synced) return;
    setNotice('');
    await change(async () => setNotice(await synced.sync(client, setupHost())));
  }
  async function install(readFiles: () => Promise<SkillFile[]>) {
    if (busy) return;
    setBusy(true);
    setError('');
    let pkg: SkillPackage | string;
    try {
      pkg = await readPackage(await readFiles());
    } catch {
      setError(t('settings.skills.couldNotReadFilesChoose'));
      setBusy(false);
      return;
    }
    if (typeof pkg === 'string') {
      setError(pkg);
      setBusy(false);
      return;
    }
    await change(
      () => client.installSkill(pkg),
      t('settings.skills.installationFailedStartSkillMd'),
    );
  }
  function drop(event: DragEvent<HTMLDivElement>) {
    event.preventDefault();
    setDragging(false);
    if (busy) return;
    const items = Array.from(event.dataTransfer.items).filter((item) => item.kind === 'file');
    const [item] = items;
    if (items.length !== 1 || !item) {
      setError(t('settings.skills.dropASkillFolderOr'));
      return;
    }
    const entry = item.webkitGetAsEntry();
    const file = item.getAsFile();
    if (entry?.isDirectory) {
      void install(() => readEntry(entry, ''));
    } else if (file?.name === 'SKILL.md') {
      void install(async () => [{ path: 'SKILL.md', file }]);
    } else {
      setError(t('settings.skills.dropASkillFolderOr'));
    }
  }
  return (
    <section
      className={`page skills-page ${dragging ? 'dragging' : ''}`}
      aria-busy={busy}
      onDragOver={(event) => {
        event.preventDefault();
        event.dataTransfer.dropEffect = busy ? 'none' : 'copy';
        if (!busy) setDragging(true);
      }}
      onDragLeave={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDragging(false);
      }}
      onDrop={drop}
    >
      <Tabs
        selectedKey={tab}
        onSelectionChange={(key) => {
          setTab(String(key));
          // The sync result is a one-off message; leaving the tab dismisses it.
          if (!busy) setNotice('');
        }}
      >
        <div className="skills-filter">
          <UiSearchField
            className="skills-search"
            ariaLabel={t('settings.skills.searchSkills')}
            placeholder={t('settings.skills.searchSkills')}
            value={query}
            onChange={setQuery}
          />
          <Tabs.ListContainer>
            <Tabs.List className="skills-tabs" aria-label={t('settings.skills.skills')}>
              {(
                [
                  ['workspace', t('settings.skills.personal')],
                  ['builtin', t('settings.skills.official')],
                  ...(synced ? [[synced.id, synced.label] as const] : []),
                ] as const
              ).map(([source, label]) => (
                <Tabs.Tab key={source} id={source}>
                  {label}
                  <Tabs.Indicator />
                </Tabs.Tab>
              ))}
            </Tabs.List>
          </Tabs.ListContainer>
          <button
            className="pill primary skills-add"
            disabled={busy}
            data-ui-tooltip={t('settings.skills.youCanAlsoDropA')}
            onClick={() => picker.current?.click()}
          >
            {busy ? (
              <LoadingLabel>{t('settings.skills.working')}</LoadingLabel>
            ) : (
              t('settings.skills.installSkill')
            )}
          </button>
          <input
            ref={picker}
            type="file"
            multiple
            hidden
            disabled={busy}
            aria-label={t('settings.skills.chooseASkillFolder')}
            {...{ webkitdirectory: '' }}
            onChange={(event) => {
              const sources = Array.from(event.currentTarget.files ?? []).map((file) => ({
                path: file.webkitRelativePath.split('/').slice(1).join('/') || file.name,
                file,
              }));
              event.currentTarget.value = '';
              if (sources.length) void install(async () => sources);
            }}
          />
        </div>
        <details className="skills-scope">
          <summary>
            <span aria-hidden="true">ⓘ </span>
            {t('settings.skills.mainChatAndGoalsAll')}
          </summary>
          <p>{t('settings.skills.skillSettingsApplyToMain')}</p>
        </details>
        {dragging && (
          <div className="skills-drop-hint">{t('settings.skills.dropToInstallTheSkill')}</div>
        )}
        <Tabs.Panel id={tab}>
          {synced && tab === synced.id && (
            <div className="skills-sync-row">
              <button
                className="pill skills-sync"
                disabled={busy}
                onClick={() => void syncSkills()}
              >
                {busy ? (
                  <LoadingLabel>{t('settings.skills.syncing')}</LoadingLabel>
                ) : (
                  synced.syncLabel(setupHost())
                )}
              </button>
              {notice && !error && <FeedbackToast>{notice}</FeedbackToast>}
            </div>
          )}
          {error && <FeedbackToast tone="danger">{error}</FeedbackToast>}
          {!items && !error && (
            <p role="status">
              <LoadingLabel>{t('settings.skills.loadingSkills')}</LoadingLabel>
            </p>
          )}
          {shown?.length === 0 && (
            <UiEmptyState
              size="sm"
              title={
                query
                  ? t('settings.skills.noMatchingSkills')
                  : tab === 'workspace'
                    ? t('settings.skills.noPersonalSkillsYetDrop')
                    : synced && tab === synced.id
                      ? synced.emptyLabel(setupHost())
                      : t('settings.skills.noOfficialSkillsYet')
              }
            />
          )}
          {shown && shown.length > 0 && (
            <div className="skills-grid">
              {shown.map((skill) => {
                const title = skill.displayName ?? skill.name;
                const overridden = skill.overridden;
                return (
                  <div
                    className="skill-row tab-card"
                    data-disabled={busy || undefined}
                    key={`${skill.source}:${skill.name}`}
                  >
                    <button
                      type="button"
                      className="skill-open tab-card-hit"
                      aria-label={t('settings.skills.viewSkill', {
                        title: title,
                        value: sourceLabel(skill.source),
                      })}
                      aria-haspopup="dialog"
                      disabled={busy}
                      onClick={() => {
                        setError('');
                        setSelected(skill);
                      }}
                    >
                      <span className="skill-open-content tab-card-body">
                        <span className="skill-copy">
                          <strong>{title}</strong>
                          <span className="skill-description">{skillDescription(skill)}</span>
                        </span>
                        <span className="skill-source">{sourceLabel(skill.source)}</span>
                        {overridden && <small>{t('settings.skills.overridden')}</small>}
                      </span>
                    </button>
                    <UiSwitch
                      role="switch"
                      aria-label={`${title} (${sourceLabel(skill.source)})`}
                      checked={skill.enabled && !overridden}
                      disabled={busy || overridden}
                      data-ui-tooltip={
                        overridden
                          ? t('settings.skills.overridden')
                          : skill.enabled
                            ? t('settings.skills.disableSkill')
                            : t('settings.skills.enableSkill')
                      }
                      onClick={() =>
                        void change(() => client.setSkillEnabled(skill.name, !skill.enabled))
                      }
                    />
                  </div>
                );
              })}
            </div>
          )}
        </Tabs.Panel>
      </Tabs>
      <OverlayPresence>
        {selected && (
          <SkillDetail
            key={`${selected.source}:${selected.name}`}
            skill={selected}
            busy={busy}
            error={error}
            onClose={() => setSelected(undefined)}
            onDelete={() =>
              void change(async () => {
                await client.deleteSkill(
                  selected.name,
                  selected.source === 'builtin' ? undefined : selected.source,
                );
                setSelected(undefined);
              })
            }
          />
        )}
      </OverlayPresence>
    </section>
  );
}
