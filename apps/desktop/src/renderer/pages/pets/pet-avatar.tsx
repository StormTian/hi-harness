import { t } from '../../i18n/locale.js';
import { LoadingSpinner } from '../../ui/loading.js';
import { createContext, useContext, useEffect, useState, type ReactNode } from 'react';
import type { PetAction, PetCatalogItem } from '@hi-harness/contracts';
import { desktopIdentity } from '../../host/account-client.js';
import { petAssetURL, readPetState } from './pet-client.js';
import { PetSprite } from './pet-sprite.js';

interface Appearance {
  item: PetCatalogItem;
  source: string;
}
declare const __HH_DEFAULT_PET__: PetCatalogItem;
function bundledPet(): Appearance {
  return {
    item: __HH_DEFAULT_PET__,
    source: './hh-default-pet/' + __HH_DEFAULT_PET__.definition!.atlas,
  };
}
interface Selection {
  identity: string;
  appearance: Appearance;
}
const PetContext = createContext<Selection | undefined>(undefined);

export function useCompanionAppearance(): Appearance | undefined {
  const selection = useContext(PetContext);
  const identity = desktopIdentity();
  if (!identity) return bundledPet();
  return selection?.identity === identity ? selection.appearance : undefined;
}

export function PetProvider({ children }: { children: ReactNode }) {
  const [selected, setSelected] = useState<Selection>();
  useEffect(() => {
    let alive = true,
      generation = 0;
    let retry: ReturnType<typeof setTimeout> | undefined;
    async function refresh() {
      clearTimeout(retry);
      const request = ++generation,
        identity = desktopIdentity();
      if (!identity) {
        setSelected(undefined);
        return;
      }
      try {
        const state = await readPetState(false);
        if (!alive || generation !== request || identity !== desktopIdentity()) return;
        const item = state.catalog?.items.find(
          (item) =>
            item.id === state.currentPetId &&
            item.contentDigest === state.currentContentDigest &&
            item.status === 'available',
        );
        setSelected({
          identity,
          appearance:
            item && item.id !== __HH_DEFAULT_PET__.id
              ? { item, source: petAssetURL(item) }
              : bundledPet(),
        });
        if (!state.catalog) retry = setTimeout(refresh, 2000);
      } catch {
        if (alive && generation === request && identity === desktopIdentity()) {
          setSelected((previous) =>
            previous?.identity === identity ? previous : { identity, appearance: bundledPet() },
          );
          retry = setTimeout(refresh, 2000);
        }
      }
    }
    const identityChanged = () => {
      setSelected(undefined);
      void refresh();
    };
    const changed = (event: Event) => {
      if ((event as CustomEvent<{ identity: string }>).detail?.identity === desktopIdentity())
        void refresh();
    };
    window.addEventListener('hh-pet-changed', changed);
    window.addEventListener('hh-identity-changed', identityChanged);
    void refresh();
    return () => {
      alive = false;
      generation++;
      clearTimeout(retry);
      window.removeEventListener('hh-pet-changed', changed);
      window.removeEventListener('hh-identity-changed', identityChanged);
    };
  }, []);
  return <PetContext value={selected}>{children}</PetContext>;
}

export function PetAvatar({
  className = '',
  action = 'idle',
  greeting = 0,
  eventKey,
  continuityKey,
  onReadyChange,
}: {
  className?: string;
  action?: PetAction;
  greeting?: number;
  eventKey?: string | undefined;
  continuityKey?: string | undefined;
  onReadyChange?(ready: boolean): void;
}) {
  const identity = desktopIdentity();
  const bundled = bundledPet();
  const preferred = useCompanionAppearance();
  const [failed, setFailed] = useState('');
  const [displayed, setDisplayed] = useState<{
    identity: string | null;
    appearance: Appearance;
  }>();
  const visible = displayed?.identity === identity ? displayed?.appearance : undefined;
  const candidate =
    preferred?.source === failed
      ? (visible ?? (preferred.source !== bundled.source ? bundled : undefined))
      : preferred;
  const ready = Boolean(visible && visible.source === candidate?.source);
  useEffect(() => {
    onReadyChange?.(ready);
  }, [onReadyChange, ready]);
  useEffect(() => {
    if (!failed || failed !== preferred?.source) return;
    const retry = setTimeout(() => setFailed(''), 2000);
    return () => clearTimeout(retry);
  }, [failed, preferred?.source]);

  // Keep the old image mounted until the new image has actually loaded in this WebView.
  const layers = visible ? [visible] : [];
  if (candidate && candidate.source !== visible?.source) layers.push(candidate);
  return (
    <span className="pet-portrait">
      <span className={`avatar pet-avatar ${className}`}>
        {layers.map((appearance) => (
          <span
            key={appearance.source}
            hidden={appearance.source !== visible?.source}
            style={appearance.source === visible?.source ? { display: 'contents' } : undefined}
          >
            <PetSprite
              item={appearance.item}
              source={appearance.source}
              eventKey={eventKey}
              continuityKey={continuityKey}
              action={action}
              greeting={greeting}
              onLoad={() => {
                if (appearance.source === candidate?.source) setDisplayed({ identity, appearance });
              }}
              onError={() => {
                if (appearance.source === preferred?.source) setFailed(appearance.source);
              }}
            />
          </span>
        ))}
        {!visible && (
          <span
            className="pet-placeholder"
            role="img"
            aria-label={t('settings.petAvatar.loadingPet')}
          >
            <LoadingSpinner />
          </span>
        )}
      </span>
    </span>
  );
}

export function chatPetAction(status: string | undefined): PetAction {
  if (status === 'failed' || status === 'unknown_outcome') return 'failed';
  if (status === 'awaiting_approval' || status === 'queued') return 'waiting';
  if (status === 'running' || status === 'starting') return 'working';
  return 'idle';
}

// The completion greeting uses the bundled onboarding pet without fetching account state.
export function SetupGreetingPet() {
  const { item, source } = bundledPet();
  return <PetSprite item={item} source={source} action="greet" eventKey="setup-complete" />;
}
