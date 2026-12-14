import { desktopBridge, windowsHost, windowsRequest } from '../../host/desktop-bridge.js';
import type { PetCatalog, PetCatalogItem } from '@hi-harness/contracts';
import { client } from '../../host/chat-client.js';
import { desktopIdentity } from '../../host/account-client.js';

export interface PetState {
  scale?: number;
  labelAutoHide?: boolean;
  catalog?: PetCatalog;
  currentPetId: string | null;
  currentContentDigest: string | null;
  desiredPetId: string | null;
  selectionRevision: string;
  notice: string;
}
export function petAssetURL(item: PetCatalogItem, path = item.definition!.atlas) {
  return `${desktopBridge() ? 'hh://app' : ''}/hh-pets/${desktopIdentity()}/${item.id}/${item.version}/${item.contentDigest}/${path}`;
}
export function petBridge() {
  if (!windowsHost()) return desktopBridge();
  return {
    async postMessage(input: unknown) {
      const value = await windowsRequest('petAction', JSON.stringify(input));
      return value === null ? null : (JSON.parse(value) as unknown);
    },
  };
}
export async function readPetState(refresh = true): Promise<PetState> {
  const native = petBridge();
  if (native)
    return (await native.postMessage({
      method: 'petState',
      refresh,
      identity: desktopIdentity(),
    })) as PetState;
  const catalog = await client.pets();
  const item = catalog.items.find((item) => item.id === catalog.defaultPetId);
  return {
    catalog,
    currentPetId: item?.id ?? null,
    currentContentDigest: item?.contentDigest ?? null,
    desiredPetId: null,
    selectionRevision: '',
    notice: '',
  };
}
