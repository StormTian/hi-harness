import { FeedbackToast } from '../../ui/result-toast.js';
import {
  desktopBridge,
  installedWindows,
  windowsHost,
  windowsRequest,
} from '../../host/desktop-bridge.js';
import { petText } from './pet-text.js';
import { t, useDesktopLanguage } from '../../i18n/locale.js';
import { LoadingLabel } from '../../ui/loading.js';
import { useEffect, useRef, useState } from 'react';
import { petGrids, type PetCatalogItem } from '@hi-harness/contracts';
import { Icon } from '../../ui/components.js';
import { desktopIdentity } from '../../host/account-client.js';
import { petBridge, readPetState, type PetState } from './pet-client.js';
import { PetFrame } from './pet-sprite.js';
import { PetPreview } from './pet-preview.js';
import { usePetLibraryTools } from './pet-library-tools.js';
import { UiSwitch } from '../../ui/ui-switch.js';

export function PetsPanel() {
  const language = useDesktopLanguage();
  const [state, setState] = useState<PetState>();
  const [selectedId, setSelectedId] = useState('');
  const [error, setError] = useState('');
  const [failedAsset, setFailedAsset] = useState('');
  const [loading, setLoading] = useState(false);
  const [applying, setApplying] = useState(false);
  const [unconfirmed, setUnconfirmed] = useState(false);
  const alive = useRef(true),
    generation = useRef(0);
  const native = petBridge();
  const devWindows = Boolean(windowsHost()) && !installedWindows();
  const supports = (item: PetCatalogItem) =>
    !devWindows ||
    (item.definition && petGrids(item.definition).every((grid) => grid.atlas.endsWith('.png')));
  async function refresh() {
    const request = ++generation.current;
    setLoading(true);
    setError('');
    try {
      const next = await readPetState();
      if (!alive.current || request !== generation.current) return;
      if (!next.catalog) {
        setError(next.notice || t('settings.pets.couldNotLoadThePet'));
        return;
      }
      setState(next);
      setUnconfirmed(false);
      setFailedAsset('');
      setSelectedId((id) =>
        next.catalog!.items.some((item) => item.id === id)
          ? id
          : (next.currentPetId ?? next.catalog!.defaultPetId ?? next.catalog!.items[0]?.id ?? ''),
      );
    } catch {
      if (alive.current && request === generation.current)
        setError(t('settings.pets.couldNotLoadThePet'));
    } finally {
      if (alive.current && request === generation.current) setLoading(false);
    }
  }
  useEffect(() => {
    alive.current = true;
    void refresh();
    return () => {
      alive.current = false;
      generation.current++;
    };
  }, []);
  const items = state?.catalog?.items;
  const selected = items?.find((item) => item.id === selectedId);
  const selectedText = selected && petText(selected, language);
  const library = usePetLibraryTools({
    state,
    selected,
    disabled: applying || loading || unconfirmed,
    onChanged: refresh,
    onApply: apply,
  });
  const current =
    selected?.id === state?.currentPetId && selected?.contentDigest === state?.currentContentDigest;
  async function apply(item: PetCatalogItem | undefined = selected): Promise<boolean> {
    if (!native || !item || !state || !supports(item)) return false;
    const identity = desktopIdentity();
    generation.current++;
    setApplying(true);
    setError('');
    let accepted = false;
    try {
      await native.postMessage({
        method: 'petSelect',
        identity,
        id: item.id,
        version: item.version,
        contentDigest: item.contentDigest,
        expectedSelectionRevision: state.selectionRevision,
      });
      accepted = true;
    } catch {
      /* A reply may be lost after commit. Read back once; never repeat the mutation. */
    }
    try {
      const next = await readPetState();
      if (!alive.current || identity !== desktopIdentity()) return false;
      if (next.catalog) setState(next);
      setSelectedId(item.id);
      setUnconfirmed(false);
      if (next.currentPetId !== item.id || next.currentContentDigest !== item.contentDigest)
        setError(
          accepted
            ? t('settings.pets.theSelectedPetChangedCheck')
            : t('settings.pets.yourCurrentPetIsStill'),
        );
      return next.currentPetId === item.id && next.currentContentDigest === item.contentDigest;
    } catch {
      if (alive.current) {
        setUnconfirmed(true);
        setError(t('settings.pets.theChangeIsUnconfirmedReopen'));
      }
      return false;
    } finally {
      if (alive.current) setApplying(false);
    }
  }
  return (
    <section className="pets-panel" aria-label={t('settings.pets.petSettings')}>
      <div className="pet-intro">
        <div>
          <span>{t('settings.pets.previewACompanionAndSelect')}</span>
        </div>
      </div>
      {library.feedback}
      {error && <FeedbackToast tone="danger">{error}</FeedbackToast>}
      {state?.notice && <FeedbackToast>{state.notice}</FeedbackToast>}
      {!state && loading && (
        <p role="status">
          <LoadingLabel>{t('settings.pets.loadingInstalledPets')}</LoadingLabel>
        </p>
      )}
      <div className="pet-manager">
        <div className="pet-list-heading">
          <span>{t('settings.pets.myPets')}</span>
          {library.toolbar}
        </div>
        {(native || installedWindows()) && <PetVisibilityControl native={desktopBridge()} />}
        <div
          className={library.dragging ? 'pet-library pet-library-dragging' : 'pet-library'}
          {...library.dropHandlers}
        >
          {library.dragging && (
            <div className="pet-drop-hint">{t('settings.pets.dropToImportAPet')}</div>
          )}
          <div
            className="pet-list"
            role="group"
            aria-label={t('settings.pets.installedPets')}
            tabIndex={0}
          >
            {items?.map((item) => (
              <div className="pet-card-row" key={item.id}>
                <button
                  type="button"
                  aria-pressed={selectedId === item.id}
                  className="pet-card"
                  onClick={() => setSelectedId(item.id)}
                >
                  <span className="pet-poster">
                    {item.definition ? (
                      <PetFrame item={item} frame={item.definition.posterFrame} />
                    ) : (
                      <span aria-hidden="true">—</span>
                    )}
                  </span>
                  <span className="pet-card-copy">
                    <strong>{petText(item, language).name}</strong>
                    <small>
                      v{item.version}
                      {' · '}{' '}
                      {item.id === state?.catalog?.defaultPetId
                        ? t('settings.pets.default')
                        : t('settings.pets.plugin')}
                    </small>
                    {(item.status === 'unavailable' || item.id === state?.currentPetId) && (
                      <span className="pet-card-status">
                        {item.status === 'unavailable'
                          ? t('settings.pets.unavailable')
                          : item.id === state?.currentPetId
                            ? t('settings.pets.inUse')
                            : null}
                      </span>
                    )}
                  </span>
                </button>
                {item.source === 'imported' && selectedId === item.id && (
                  <button
                    type="button"
                    className="pet-icon-button pet-card-delete"
                    data-ui-tooltip={t('settings.pets.deletePet')}
                    aria-label={t('settings.pets.deleteNamedPet', {
                      pet: petText(item, language).name,
                    })}
                    disabled={library.blocked}
                    onClick={() => library.requestDelete(item)}
                  >
                    <Icon name="trash" />
                  </button>
                )}
              </div>
            ))}
          </div>
        </div>
        {selected && selectedText && (
          <article className="pet-detail">
            <div className="pet-detail-heading">
              <h3>{selectedText.name}</h3>
              <span>v{selected.version}</span>
            </div>
            <p className="pet-description" data-ui-tooltip={selectedText.description}>
              {selectedText.description}
            </p>
            {selected.status === 'available' && selected.definition ? (
              <PetPreview
                key={selected.id + selected.contentDigest}
                item={selected}
                onError={() => setFailedAsset(selected.id)}
              />
            ) : (
              <p className="pet-unavailable" role="status">
                {t('settings.pets.thisPetIsUnavailableCheck')}
              </p>
            )}
            {failedAsset === selected.id && (
              <FeedbackToast tone="danger">
                {t('settings.pets.couldNotLoadThePreview')}
              </FeedbackToast>
            )}
            {library.sizeControl}
            {devWindows && selected.status === 'available' && !supports(selected) && (
              <p className="pet-notice">{t('settings.pets.windowsPngOnly')}</p>
            )}
            {native ? (
              <button
                className="pill primary pet-apply"
                disabled={
                  library.blocked ||
                  applying ||
                  loading ||
                  unconfirmed ||
                  current ||
                  selected.status !== 'available' ||
                  !supports(selected) ||
                  failedAsset === selected.id
                }
                onClick={() => void apply()}
              >
                {applying ? (
                  <LoadingLabel>{t('settings.pets.switchingPets')}</LoadingLabel>
                ) : current ? (
                  t('settings.pets.currentlyInUse')
                ) : (
                  t('settings.pets.useThisPet')
                )}
              </button>
            ) : (
              <p className="pet-notice">{t('settings.pets.previewHereAndApplyYour')}</p>
            )}
          </article>
        )}
      </div>
    </section>
  );
}

function PetVisibilityControl({
  native,
}: {
  native: { postMessage(input: unknown): Promise<unknown> } | undefined;
}) {
  const [visible, setVisible] = useState<boolean>();
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let readCurrent = true;
    function changed(event: Event) {
      readCurrent = false;
      setVisible((event as CustomEvent<boolean>).detail);
      setFailed(false);
    }
    window.addEventListener('hh-pet-visibility-changed', changed);
    const request = native
      ? native.postMessage({ method: 'petVisibility', identity: desktopIdentity() })
      : windowsRequest('petVisibility').then((value) => value === 'true');
    void request.then(
      (value) => {
        if (readCurrent) setVisible(value as boolean);
      },
      () => {
        if (readCurrent) setFailed(true);
      },
    );
    return () => {
      readCurrent = false;
      window.removeEventListener('hh-pet-visibility-changed', changed);
    };
  }, [native]);

  async function changeVisibility(next: boolean) {
    setSaving(true);
    setFailed(false);
    try {
      if (!native) await windowsRequest('setPetVisibility', String(next));
      else
        await native.postMessage({
          method: 'setPetVisibility',
          identity: desktopIdentity(),
          visible: next,
        });
    } catch {
      setFailed(true);
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="pet-visibility">
      <label className="pet-label-toggle">
        <span>{t('settings.pets.showDesktopPet')}</span>
        <UiSwitch
          as="input"
          role="switch"
          checked={visible ?? false}
          disabled={visible === undefined || saving}
          onChange={(event) => void changeVisibility(event.target.checked)}
        />
      </label>
      {failed && (
        <FeedbackToast tone="danger">{t('settings.pets.visibilityUnconfirmed')}</FeedbackToast>
      )}
    </div>
  );
}
