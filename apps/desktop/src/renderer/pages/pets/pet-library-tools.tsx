import { FeedbackToast, useResultToast } from '../../ui/result-toast.js';
import { presentation } from '../../app/desktop-presentation.js';
import { OverlayPresence } from '../../ui/overlay-presence.js';
import { petText } from './pet-text.js';
import { desktopLanguage, t } from '../../i18n/locale.js';
import { LoadingLabel } from '../../ui/loading.js';
import { useEffect, useRef, useState } from 'react';
import { petZipMaxBytes, type PetCatalogItem } from '@hi-harness/contracts';
import { client } from '../../host/chat-client.js';
import { desktopIdentity } from '../../host/account-client.js';
import { petBridge, type PetState } from './pet-client.js';
import { desktopBridge, installedWindows } from '../../host/desktop-bridge.js';
import { IconButton, Drawer, Icon } from '../../ui/components.js';
import { PetPreview } from './pet-preview.js';
import { UiSwitch } from '../../ui/ui-switch.js';
import { UiTooltip } from '../../ui/ui-tooltip.js';
import {
  exportPetArchive,
  importPetArchive,
  inspectPetArchive,
  packPetFolder,
  readLinkedPetArchive,
  type PetArchivePreview,
} from './pet-archive.js';

function PetImportPreview({ preview, onError }: { preview: PetArchivePreview; onError(): void }) {
  const [urls, setURLs] = useState<ReadonlyMap<string, string>>();
  useEffect(() => {
    const sources = new Map(
      Array.from(preview.images, ([path, image]) => [path, URL.createObjectURL(image)]),
    );
    setURLs(sources);
    return () => {
      for (const url of sources.values()) URL.revokeObjectURL(url);
    };
  }, [preview]);
  return (
    urls && <PetPreview item={preview.item} source={(path) => urls.get(path)!} onError={onError} />
  );
}

export function usePetLibraryTools({
  state,
  selected,
  disabled,
  onChanged,
  onApply,
}: {
  state: PetState | undefined;
  selected: PetCatalogItem | undefined;
  disabled: boolean;
  onChanged(): Promise<void>;
  onApply(item: PetCatalogItem): Promise<boolean>;
}) {
  const [scaleValue, setScaleValue] = useState(100);
  useEffect(() => {
    setScaleValue(Math.round((state?.scale ?? 1) * 100));
  }, [state?.scale]);
  const file = useRef<HTMLInputElement>(null);
  const folder = useRef<HTMLInputElement>(null);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  type ImportCandidate = {
    preview: PetArchivePreview;
    archive: Uint8Array<ArrayBuffer>;
    identity: string | null;
    expectedDigest: string | null;
    apply: boolean;
  };
  const [pending, setPending] = useState<ImportCandidate>();
  const previewText = pending && petText(pending.preview.item);
  const reading = useRef(false);
  const [dragging, setDragging] = useState(false);
  const [busy, setBusy] = useState(false);
  const { showToast: setMessage, dismissToast, toast } = useResultToast('danger', 6000);
  const [deleting, setDeleting] = useState<PetCatalogItem>();
  const [uncertain, setUncertain] = useState(false);
  const [previewFailed, setPreviewFailed] = useState(false);
  const percent = new Intl.NumberFormat(desktopLanguage(), { style: 'percent' });
  const native = installedWindows() ? petBridge() : desktopBridge();
  const blocked = disabled || busy || uncertain;
  async function inspect(
    load: () => Promise<Uint8Array<ArrayBuffer>>,
    dropped = false,
    confirm = false,
  ) {
    if (reading.current || blocked) return;
    reading.current = true;
    setBusy(true);
    dismissToast();
    setPending(undefined);
    setDeleting(undefined);
    setPreviewFailed(false);
    const identity = desktopIdentity();
    try {
      const zip = await load();
      if (!alive.current || identity !== desktopIdentity()) return;
      const [preview, catalog] = await Promise.all([inspectPetArchive(zip), client.pets()]);
      if (!alive.current || identity !== desktopIdentity()) return;
      const candidate: ImportCandidate = {
        preview,
        archive: zip,
        identity,
        apply: dropped,
        expectedDigest:
          catalog.items.find((pet) => pet.id === preview.item.id)?.contentDigest ?? null,
      };
      setDeleting(undefined);
      if (dropped && !confirm && candidate.expectedDigest === null)
        await mutate('import', candidate);
      else setPending(candidate);
    } catch (error) {
      const code = error instanceof Error ? error.message : '';
      setMessage(
        code === 'too_large'
          ? t('settings.petLibraryTools.chooseAPetZipUp')
          : t('settings.petLibraryTools.couldNotReadThePet'),
      );
    } finally {
      reading.current = false;
      setBusy(false);
    }
  }
  const linkReading = useRef(false);
  const readLink = useRef<() => void>(() => {});
  readLink.current = () => {
    if (!native || blocked || pending || linkReading.current) return;
    linkReading.current = true;
    const identity = desktopIdentity();
    void readLinkedPetArchive()
      .then(async (archive) => {
        if (!alive.current || identity !== desktopIdentity() || !archive) return;
        await inspect(() => Promise.resolve(archive), true, true);
      })
      .catch(() => {
        if (alive.current && identity === desktopIdentity())
          setMessage(t('settings.petLibraryTools.appLinkFailed'));
      })
      .finally(() => {
        linkReading.current = false;
      });
  };
  useEffect(() => {
    const receive = () => readLink.current();
    window.addEventListener('hh-open-pets', receive);
    return () => window.removeEventListener('hh-open-pets', receive);
  }, []);
  useEffect(() => {
    readLink.current();
  }, [blocked, pending]);
  function inspectFile(chosen: File, dropped = false) {
    if (!chosen.name.toLowerCase().endsWith('.zip')) {
      setMessage(t('settings.petLibraryTools.dropOnePetZipFile'));
      return;
    }
    if (chosen.size > petZipMaxBytes) {
      setMessage(t('settings.petLibraryTools.chooseAPetZipUp'));
      return;
    }
    void inspect(async () => new Uint8Array(await chosen.arrayBuffer()), dropped);
  }
  async function mutate(kind: 'import' | 'delete', candidate = pending) {
    const target = kind === 'import' ? candidate?.preview.item : deleting;
    if (!target || (kind === 'import' && candidate?.identity !== desktopIdentity())) return;
    setBusy(true);
    dismissToast();
    const identity = desktopIdentity();
    try {
      try {
        if (kind === 'import' && candidate)
          await importPetArchive(candidate.archive, candidate.expectedDigest);
        else await client.deletePet(target.id, target.contentDigest);
      } catch {
        /* Read back once before deciding whether the operation committed. */
      }
      if (!alive.current || identity !== desktopIdentity()) return;
      const catalog = await client.pets();
      if (!alive.current || identity !== desktopIdentity()) return;
      const actual = catalog.items.find((pet) => pet.id === target.id);
      const done = kind === 'delete' ? !actual : actual?.contentDigest === target.contentDigest;
      setMessage(
        done
          ? kind === 'delete'
            ? t('settings.petLibraryTools.petDeleted')
            : t('settings.petLibraryTools.petImportedSelectItIn')
          : t('settings.petLibraryTools.theOperationIsIncompleteOr'),
        done ? 'default' : 'danger',
      );
      setPending(undefined);
      setDeleting(undefined);
      if (done && kind === 'import' && candidate?.apply && actual) {
        const applied = await onApply(actual);
        setMessage(
          applied
            ? t('settings.petLibraryTools.importedAndApplied', {
                pet: petText(actual).name,
              })
            : t('settings.petLibraryTools.thePetWasImportedCheck'),
          applied ? 'default' : 'danger',
        );
      } else await onChanged();
    } catch {
      setUncertain(true);
      setPending(undefined);
      setDeleting(undefined);
      setMessage(t('settings.petLibraryTools.theResultIsUnconfirmedRefresh'), 'danger');
    } finally {
      setBusy(false);
    }
  }
  async function exportPet() {
    if (!selected) return;
    setBusy(true);
    dismissToast();
    try {
      if (native)
        await native.postMessage({
          method: 'petExport',
          identity: desktopIdentity(),
          id: selected.id,
          contentDigest: selected.contentDigest,
        });
      else {
        const archive = await exportPetArchive(selected.id, selected.contentDigest);
        const url = URL.createObjectURL(archive.file);
        const link = document.createElement('a');
        link.href = url;
        link.download = archive.filename;
        link.click();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
      }
    } catch {
      setMessage(t('settings.petLibraryTools.exportDidNotCompleteReopen'));
    } finally {
      setBusy(false);
    }
  }
  async function scale(value: number) {
    if (!native) return;
    setScaleValue(value);
    dismissToast();
    try {
      await native.postMessage({
        method: 'petScale',
        identity: desktopIdentity(),
        scale: value / 100,
      });
    } catch {
      setMessage(t('settings.petLibraryTools.theSizeChangeIsUnconfirmed'), 'danger');
    }
  }
  const importPetLabel = t('settings.petLibraryTools.importPet');
  const importFolderLabel = t('settings.petLibraryTools.importFolder');
  const exportPetLabel = t('settings.petLibraryTools.exportSelectedPet');
  return {
    dragging,
    dropHandlers: {
      onDragOver(event: React.DragEvent) {
        if (!event.dataTransfer.types.includes('Files')) return;
        event.preventDefault();
        event.dataTransfer.dropEffect = blocked ? 'none' : 'copy';
        setDragging(!blocked);
      },
      onDragLeave(event: React.DragEvent) {
        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDragging(false);
      },
      onDrop(event: React.DragEvent) {
        event.preventDefault();
        setDragging(false);
        if (blocked || reading.current) return;
        const files = event.dataTransfer.files;
        if (files.length === 1) inspectFile(files[0]!, true);
        else setMessage(t('settings.petLibraryTools.dropOnePetZipFile'));
      },
    },
    requestDelete(item: PetCatalogItem) {
      dismissToast();
      setDeleting(item);
      setPending(undefined);
    },
    blocked,
    toolbar: (
      <div className="pet-toolbar">
        {presentation?.petGalleryUrl && (
          <a
            className="pet-gallery-link"
            href={presentation.petGalleryUrl}
            target="_blank"
            rel="noreferrer"
          >
            {t('settings.petLibraryTools.adoptPet')}
          </a>
        )}
        <button
          className="pet-icon-button"
          aria-label={importPetLabel}
          disabled={blocked}
          onClick={() => file.current?.click()}
        >
          <Icon name="import" />
          <UiTooltip className="pet-toolbar-tooltip" aria-hidden="true">
            {importPetLabel}
          </UiTooltip>
        </button>
        <input
          hidden
          ref={file}
          type="file"
          accept=".zip,application/zip"
          onChange={(event) => {
            const chosen = event.target.files?.[0];
            event.target.value = '';
            if (chosen) inspectFile(chosen);
          }}
        />
        <button
          className="pet-icon-button"
          aria-label={importFolderLabel}
          disabled={blocked}
          onClick={() => folder.current?.click()}
        >
          <Icon name="folder" />
          <UiTooltip className="pet-toolbar-tooltip" aria-hidden="true">
            {importFolderLabel}
          </UiTooltip>
        </button>
        <input
          hidden
          ref={(node) => {
            folder.current = node;
            node?.setAttribute('webkitdirectory', '');
          }}
          type="file"
          onChange={(event) => {
            const files = Array.from(event.target.files ?? []);
            event.target.value = '';
            if (files.length) void inspect(() => packPetFolder(files));
          }}
        />
        {selected && selected.id !== state?.catalog?.defaultPetId && (
          <button
            className="pet-icon-button"
            aria-label={exportPetLabel}
            disabled={blocked || !selected || selected.status !== 'available'}
            onClick={() => void exportPet()}
          >
            <Icon name="export" />
            <UiTooltip className="pet-toolbar-tooltip" aria-hidden="true">
              {exportPetLabel}
            </UiTooltip>
          </button>
        )}
      </div>
    ),
    sizeControl: native ? (
      <div
        className="pet-scale"
        role="group"
        aria-label={t('settings.petLibraryTools.desktopPetSize')}
      >
        <div className="pet-scale-heading">
          <label htmlFor="pet-scale">{t('settings.petLibraryTools.petSize')}</label>
          <button
            className="pet-icon-button"
            type="button"
            aria-label={t('settings.petLibraryTools.resetTo100')}
            data-ui-tooltip={t('settings.petLibraryTools.resetTo100')}
            disabled={blocked || scaleValue === 100}
            onClick={() => void scale(100)}
          >
            <Icon name="reset" />
          </button>
          <output htmlFor="pet-scale">{percent.format(scaleValue / 100)}</output>
        </div>
        <input
          id="pet-scale"
          type="range"
          min="25"
          max="500"
          step="1"
          value={scaleValue}
          disabled={blocked}
          aria-valuetext={percent.format(scaleValue / 100)}
          onChange={(event) => void scale(Number(event.target.value))}
        />
        <label className="pet-label-toggle">
          <span>{t('settings.petLibraryTools.automaticallyHideTheLabel')}</span>
          <UiSwitch
            as="input"
            role="switch"
            checked={state?.labelAutoHide ?? false}
            disabled={blocked}
            onChange={async (event) => {
              const enabled = event.target.checked;
              setBusy(true);
              try {
                await native.postMessage({
                  method: 'petLabelAutoHide',
                  identity: desktopIdentity(),
                  enabled,
                });
                await onChanged();
              } catch {
                setMessage(t('settings.petLibraryTools.theLabelSettingIsUnconfirmed'), 'danger');
              } finally {
                setBusy(false);
              }
            }}
          />
        </label>
      </div>
    ) : null,
    feedback: (
      <>
        {toast}
        {uncertain && (
          <IconButton
            icon="refresh"
            label={t('settings.petLibraryTools.refreshCatalog')}
            disabled={busy}
            onClick={async () => {
              setBusy(true);
              try {
                await client.pets();
                await onChanged();
                setUncertain(false);
                setMessage(t('settings.petLibraryTools.theCatalogWasRefreshedCheck'), 'default');
              } catch {
                setMessage(t('settings.petLibraryTools.theCatalogIsStillUnavailable'));
              } finally {
                setBusy(false);
              }
            }}
          />
        )}
        <OverlayPresence>
          {pending && (
            <Drawer
              className="pet-confirm-dialog"
              title={
                pending.expectedDigest
                  ? t('settings.petLibraryTools.updatePet')
                  : t('settings.petLibraryTools.importPet')
              }
              onClose={() => {
                if (!busy) setPending(undefined);
              }}
            >
              <h3>{previewText?.name}</h3>
              {previewText?.description && <p>{previewText.description}</p>}
              <PetImportPreview preview={pending.preview} onError={() => setPreviewFailed(true)} />
              <p>
                {pending.expectedDigest
                  ? t('settings.petLibraryTools.confirmReplacement', {
                      version: pending.preview.item.version,
                      followup: pending.apply
                        ? t('settings.petLibraryTools.confirmToApplyThisVersion')
                        : '',
                    })
                  : t('settings.petLibraryTools.confirmToAddThisPet')}
              </p>
              {previewFailed && (
                <FeedbackToast tone="danger">
                  {t('settings.petLibraryTools.thePreviewFailedCheckThe')}
                </FeedbackToast>
              )}
              <div className="pet-confirm-actions">
                <button
                  className="pill primary"
                  disabled={blocked || previewFailed}
                  onClick={() => void mutate('import')}
                >
                  {busy ? (
                    <LoadingLabel>{t('settings.petLibraryTools.importing')}</LoadingLabel>
                  ) : pending.expectedDigest ? (
                    t('settings.petLibraryTools.confirmUpdate')
                  ) : (
                    t('settings.petLibraryTools.confirmImport')
                  )}
                </button>
                <button className="pill" disabled={busy} onClick={() => setPending(undefined)}>
                  {t('settings.petLibraryTools.cancel')}
                </button>
              </div>
            </Drawer>
          )}
        </OverlayPresence>
        <OverlayPresence>
          {deleting && (
            <Drawer
              className="pet-confirm-dialog pet-delete-dialog"
              title={t('settings.petLibraryTools.deleteThisPet')}
              onClose={() => {
                if (!busy) setDeleting(undefined);
              }}
            >
              <p>
                {t('settings.petLibraryTools.removeNamedPet', { pet: petText(deleting).name })}{' '}
                {deleting.id === state?.currentPetId
                  ? t('settings.petLibraryTools.theDefaultPetWillBecome')
                  : t('settings.petLibraryTools.yourCurrentPetWillStay')}
              </p>
              <p className="pet-confirm-hint">{t('settings.petLibraryTools.youCanImportThePet')}</p>
              <div className="pet-confirm-actions">
                <button
                  className="pill pet-danger-button"
                  disabled={blocked}
                  onClick={() => void mutate('delete')}
                >
                  {busy ? (
                    <LoadingLabel>{t('settings.petLibraryTools.deleting')}</LoadingLabel>
                  ) : (
                    t('settings.petLibraryTools.confirmDeletion')
                  )}
                </button>
                <button
                  className="pill"
                  autoFocus
                  disabled={busy}
                  onClick={() => setDeleting(undefined)}
                >
                  {t('settings.petLibraryTools.cancel')}
                </button>
              </div>
            </Drawer>
          )}
        </OverlayPresence>
      </>
    ),
  };
}
