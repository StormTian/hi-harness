import { createHash } from 'node:crypto';
import { gunzipSync } from 'node:zlib';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { readOptionalTextFile, writePrivateTextFile, readPackageAsset } from '@hi-harness/fs';
import type {
  ChannelApplicationPage,
  ChannelCatalogQuery,
  ChannelPresentation,
} from '@hi-harness/contracts';
import { projectRequest, readProject } from './project.js';

const item = z.object({
  slug: z.string(),
  name: z.string(),
  description: z.string().nullish(),
  logo: z.string().nullish(),
  category: z.string().nullish(),
});
const category = z.object({ id: z.string(), name: z.string() });
const toolkit = z.object({
  slug: z.string(),
  name: z.string(),
  meta: z.object({
    logo: z.string().nullish(),
    description: z.string().nullish(),
    app_url: z.string().nullish(),
    categories: z.array(z.object({ name: z.string() })).default([]),
  }),
});
const remotePage = z.object({ items: z.array(toolkit), next_cursor: z.string().nullish() });
const pageSize = 18;
const publicUrl = 'https://docs.composio.dev/data/toolkits.json';
const hash = (s: string) => createHash('sha256').update(s).digest('hex');
const pendingImages = new Map<string, Promise<string>>();
async function brandLogo(root: string, url: string | null | undefined) {
  if (!url || !/^https:\/\/(logos|assets)\.composio\.dev\//.test(url)) return '';
  const path = join(root, 'logos', hash(url));
  const current = pendingImages.get(path);
  if (current) return current;
  const work = (async () => {
    const saved = await readOptionalTextFile(path);
    if (saved) return saved;
    const reply = await fetch(url, { signal: AbortSignal.timeout(4500) });
    const mime = reply.headers.get('content-type')?.split(';')[0]?.trim();
    if (
      !reply.ok ||
      !mime ||
      ![
        'image/png',
        'image/jpeg',
        'image/webp',
        'image/svg+xml',
        'image/gif',
        'image/x-icon',
        'image/vnd.microsoft.icon',
        'image/avif',
      ].includes(mime) ||
      Number(reply.headers.get('content-length')) > 512000
    )
      return '';
    const data = Buffer.from(await reply.arrayBuffer());
    if (data.length > 512000 || !data.length) return '';
    const image = 'data:' + mime + ';base64,' + data.toString('base64');
    await writePrivateTextFile(path, image);
    return image;
  })()
    .catch(() => '')
    .finally(() => pendingImages.delete(path));
  pendingImages.set(path, work);
  return work;
}
export const presentation = (
  name: string,
  description = '',
  logo = '',
  categories: readonly string[] = [],
  website?: string,
): ChannelPresentation => ({
  name,
  description,
  summary: '',
  logo,
  categories,
  ...(website && /^https?:\/\//.test(website) ? { website } : {}),
  sources: [],
  abilities: [],
  permissions: [],
});
type Card = {
  slug: string;
  name: string;
  description?: string | null | undefined;
  logo?: string | null | undefined;
  categories: string[];
  website?: string | null | undefined;
};
export function applicationCatalog(root: string, pluginId: string) {
  const publicCache = join(root, 'public.json');
  type Snapshot = { items: z.infer<typeof item>[]; etag: string; checked: number };
  let snapshot: Promise<Snapshot> | undefined;
  let refresh: Promise<void> | undefined;
  let retryAfter = 0;
  async function publicList() {
    snapshot ??= (async () => {
      const disk = await readOptionalTextFile(publicCache);
      if (disk) return JSON.parse(disk) as Snapshot;
      const bytes = await readPackageAsset(
        fileURLToPath(new URL('../', import.meta.url)),
        'catalog.json.gz',
      );
      return {
        items: z.array(item).parse(JSON.parse(gunzipSync(bytes).toString())),
        etag: '',
        checked: 0,
      };
    })();
    const saved = await snapshot;
    if (Date.now() > Math.max(saved.checked + 3600000, retryAfter) && !refresh) {
      refresh = (async () => {
        const response = await fetch(publicUrl, {
          headers: saved.etag ? { 'If-None-Match': saved.etag } : {},
          signal: AbortSignal.timeout(30000),
        });
        if (!response.ok && response.status !== 304) throw new Error('catalog_unavailable');
        const next =
          response.status === 304
            ? { ...saved, checked: Date.now() }
            : {
                items: z
                  .array(item)
                  .min(1)
                  .parse(await response.json()),
                etag: response.headers.get('etag') ?? '',
                checked: Date.now(),
              };
        await writePrivateTextFile(publicCache, JSON.stringify(next));
        snapshot = Promise.resolve(next);
      })()
        .catch(() => {
          retryAfter = Date.now() + 300000;
        })
        .finally(() => {
          refresh = undefined;
        });
    }
    return saved.items;
  }
  async function page(directory: string, q: ChannelCatalogQuery): Promise<ChannelApplicationPage> {
    const project = await readProject(directory);
    let cards: Card[], categories: string[], next: string | undefined;
    if (project) {
      const cacheDir = join(directory, 'catalog', hash(project.org + ' ' + project.id));
      async function cached(path: string) {
        const file = join(cacheDir, hash(path));
        const raw = await readOptionalTextFile(file);
        const last = raw ? (JSON.parse(raw) as { at: number; value: unknown }) : undefined;
        if (last && Date.now() - last.at < 300000) return last.value;
        try {
          const value = await projectRequest(directory, project!, path);
          await writePrivateTextFile(file, JSON.stringify({ at: Date.now(), value }));
          return value;
        } catch (error) {
          if (
            last &&
            !(
              error instanceof Error &&
              'code' in error &&
              ['unauthorized', 'insufficient_scope'].includes(String(error.code))
            )
          )
            return last.value;
          throw error;
        }
      }
      const groups = z
        .object({ items: z.array(category) })
        .parse(await cached('/api/v3.1/toolkits/categories')).items;
      const params = new URLSearchParams({
        limit: String(pageSize),
        sort_by: 'usage',
        type: 'all',
      });
      if (q.search) params.set('search', q.search);
      if (q.category)
        params.set('category', groups.find((c) => c.name === q.category)?.id ?? q.category);
      if (q.cursor) params.set('cursor', q.cursor);
      const data = q.applicationId
        ? {
            items: [
              toolkit.parse(
                await cached('/api/v3.1/toolkits/' + encodeURIComponent(q.applicationId)),
              ),
            ],
            next_cursor: null,
          }
        : remotePage.parse(await cached('/api/v3.1/toolkits?' + params));
      categories = groups.map((c) => c.name);
      next = data.next_cursor ?? undefined;
      cards = data.items.map((a) => ({
        slug: a.slug,
        name: a.name,
        description: a.meta.description,
        logo: a.meta.logo,
        categories: a.meta.categories.map((c) => c.name),
        website: a.meta.app_url,
      }));
    } else {
      const all = await publicList();
      categories = [...new Set(all.flatMap((a) => (a.category ? [a.category] : [])))].sort();
      const search = q.search?.trim().toLowerCase() ?? '';
      const filtered = all.filter(
        (a) =>
          (!q.applicationId || a.slug.toLowerCase() === q.applicationId) &&
          (!q.category || a.category === q.category) &&
          (!search ||
            (a.name + ' ' + a.slug + ' ' + (a.description ?? '')).toLowerCase().includes(search)),
      );
      if (search)
        filtered.sort(
          (a, b) =>
            Number(b.slug.toLowerCase() === search) - Number(a.slug.toLowerCase() === search),
        );
      const offset = Number(q.cursor ?? 0);
      if (!Number.isSafeInteger(offset) || offset < 0) throw new Error('invalid_cursor');
      cards = filtered
        .slice(offset, offset + pageSize)
        .map((a) => ({ ...a, categories: a.category ? [a.category] : [] }));
      if (offset + pageSize < filtered.length) next = String(offset + pageSize);
    }
    const applications = await Promise.all(
      cards.map(async (a, index) => ({
        ...(!q.cursor && !q.search && !q.category && index < 6 ? { popular: true } : {}),
        applicationId: a.slug.toLowerCase(),
        pluginId,
        presentation: presentation(
          a.name,
          a.description ?? '',
          await brandLogo(root, a.logo),
          a.categories,
          a.website ?? undefined,
        ),
      })),
    );
    return { applications, categories, ...(next ? { nextCursor: next } : {}) };
  }
  return page;
}
