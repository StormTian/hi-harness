import { petAssetsMaxBytes, petZipMaxBytes, type PetCatalogItem } from '@hi-harness/contracts';
import { desktopIdentity } from '../../host/account-client.js';
import { installedWindows, windowsRequest } from '../../host/desktop-bridge.js';

export type PetArchivePreview = { item: PetCatalogItem; images: ReadonlyMap<string, Blob> };

async function transfer(path: string, body?: Uint8Array<ArrayBuffer> | string, expected?: string) {
  const native = window.webkit?.messageHandlers?.hh;
  const response = await fetch((native ? 'hh://app' : '') + '/hh-pet-archive/' + path, {
    method: 'POST',
    headers: {
      'content-type': typeof body === 'string' ? 'application/json' : 'application/zip',
      'x-hh-identity': desktopIdentity() ?? '',
      ...(expected === undefined ? {} : { 'x-hh-pet-expected-digest': expected }),
    },
    ...(body === undefined ? {} : { body }),
    redirect: 'error',
    signal: AbortSignal.timeout(120_000),
  });
  if (!response.ok) {
    const error = await response.json();
    if (['unauthenticated', 'identity_changed'].includes(error.error))
      window.dispatchEvent(new Event('hh-session-expired'));
    throw new Error(error.error || 'gateway_http_' + response.status);
  }
  return response;
}

export async function readLinkedPetArchive() {
  if (installedWindows()) {
    const identity = desktopIdentity();
    if (!identity) return;
    const reference = await windowsRequest('takePetLink', identity);
    if (!reference || identity !== desktopIdentity()) return;
    const response = (JSON.parse(reference) as { local?: boolean }).local
      ? await transfer('link')
      : await transfer('resolve', reference);
    if (response.status === 204) return;
    const zip = new Uint8Array(await response.arrayBuffer());
    if (
      response.headers.get('content-type')?.split(';')[0] !== 'application/zip' ||
      zip.byteLength > petZipMaxBytes
    )
      throw new Error('invalid_pet_archive');
    return zip;
  }
  const response = await transfer('link');
  return response.status === 204 ? undefined : new Uint8Array(await response.arrayBuffer());
}

export async function inspectPetArchive(zip: Uint8Array<ArrayBuffer>): Promise<PetArchivePreview> {
  const response = await transfer('inspect', zip);
  const form = await response.formData();
  const item = JSON.parse(String(form.get('item'))) as PetCatalogItem;
  const images = new Map<string, Blob>();
  for (const { path } of item.files) {
    const image = form.get(path);
    if (!(image instanceof Blob)) throw new Error('Pet preview image missing');
    images.set(path, image);
  }
  return { item, images };
}

export async function importPetArchive(
  zip: Uint8Array<ArrayBuffer>,
  expectedDigest: string | null,
) {
  await transfer('import', zip, expectedDigest ?? 'none');
}

export async function exportPetArchive(id: string, contentDigest: string) {
  const response = await transfer(id + '/export', JSON.stringify({ contentDigest }));
  return { file: await response.blob(), filename: id + '.zip' };
}

export async function packPetFolder(files: readonly File[]) {
  const entries = files.flatMap((file) => {
    const path = file.webkitRelativePath.slice(file.webkitRelativePath.indexOf('/') + 1);
    return path === 'pet.json' || /^assets\/[a-zA-Z0-9_-]+\.(png|svg|gif)$/.test(path)
      ? [{ file, path }]
      : [];
  });
  if (
    entries.length < 2 ||
    entries.length > 33 ||
    !entries.some(({ path }) => path === 'pet.json') ||
    entries.some(({ file, path }) => path === 'pet.json' && file.size > 64 * 1024) ||
    entries.reduce((size, { file, path }) => size + (path === 'pet.json' ? 0 : file.size), 0) >
      petAssetsMaxBytes
  )
    throw new Error('Invalid pet folder');
  const { zipSync } = await import('fflate');
  const images = Object.fromEntries(
    await Promise.all(
      entries.map(
        async ({ file, path }) => [path, new Uint8Array(await file.arrayBuffer())] as const,
      ),
    ),
  );
  // zipSync allocates the resulting ZIP in its own ArrayBuffer.
  const zip = zipSync(images, { level: 0 }) as Uint8Array<ArrayBuffer>;
  if (zip.byteLength > petZipMaxBytes) throw new Error('too_large');
  return zip;
}
