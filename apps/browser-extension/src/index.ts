import { browserPageUrlLimit } from '@hi-harness/contracts/browser-activity';

export interface BrowsedPage {
  url: string;
  title: string;
  seconds: number;
}
export function activityUrl(raw: string | undefined): string | null {
  if (!raw) return null;
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return null;
  }
  if (!['http:', 'https:'].includes(u.protocol) || u.username || u.password) return null;
  for (const k of [...u.searchParams.keys()])
    if (
      /^(utm_.+|gclid|fbclid|token|access_token|id_token|session|code|password|signature|key)$/i.test(
        k,
      )
    )
      u.searchParams.delete(k);
  if (!/^#\//.test(u.hash)) u.hash = '';
  return u.href.length <= browserPageUrlLimit ? u.href : null;
}
type PageTime = { url: string; title: string; ms: number };

export function addPageTime(
  totals: Record<string, PageTime>,
  page: Pick<PageTime, 'url' | 'title'>,
  ms: number,
) {
  if (ms <= 0) return;
  const row = (totals[page.url] ??= { url: page.url, title: page.title, ms: 0 });
  row.ms += ms;
  row.title = page.title;
}

export function rankedPages(rows: Iterable<PageTime>): BrowsedPage[] {
  return [...rows]
    .filter((v) => v.ms >= 20000)
    .sort((a, b) => b.ms - a.ms || a.url.localeCompare(b.url))
    .slice(0, 30)
    .map((v) => ({ url: v.url, title: v.title, seconds: Math.floor(v.ms / 1000) }));
}

export function siteHostname(input: string): string | null {
  const value = input.trim();
  if (!value || /\s/.test(value)) return null;
  try {
    const url = new URL(value.includes('://') ? value : 'https://' + value);
    if (
      !['http:', 'https:'].includes(url.protocol) ||
      url.username ||
      url.password ||
      !url.hostname
    )
      return null;
    return url.hostname.toLowerCase().replace(/\.$/, '');
  } catch {
    return null;
  }
}
export function blockedSite(hostname: string, domains: string[]): string | undefined {
  const host = hostname.toLowerCase().replace(/\.$/, '');
  return domains.find((domain) => host === domain || host.endsWith('.' + domain));
}
