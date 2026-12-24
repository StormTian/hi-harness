import { fromMarkdown } from 'mdast-util-from-markdown';
import { gfmFromMarkdown } from 'mdast-util-gfm';
import { gfm } from 'micromark-extension-gfm';
import { toAuthorizedRelativePath, sniffSafeImageMimeType } from '@hi-harness/fs';
import { chatInlineImagePath, extractAttachmentViews } from '@hi-harness/contracts/chat-attachment';
import type { ProgressInlineImageRef } from '@hi-harness/contracts';

export { toAuthorizedRelativePath, sniffSafeImageMimeType };

export type InlineImageTargetKind = 'local' | 'remote' | 'unsafe';

export interface ParsedInlineImageNode {
  /** 0-based deterministic index among local images in this Markdown document. */
  index: number;
  alt: string;
  rawTarget: string;
  /** Decoded filesystem candidate paths (tried in order against authorized root). */
  candidates: readonly string[];
  /** Character span [start, end) of the image syntax in the original Markdown. */
  start: number;
  end: number;
  syntax: 'markdown' | 'reference' | 'html';
  /** Normalized reference label when syntax === 'reference'. */
  refLabel?: string;
}

interface TextReplacement {
  start: number;
  end: number;
  text: string;
}

interface RefDefinition {
  label: string;
  target: string;
  start: number;
  end: number;
}

interface MdastNode {
  type: string;
  value?: string;
  url?: string;
  alt?: string | null;
  identifier?: string;
  children?: MdastNode[];
  position?: { start?: { offset?: number }; end?: { offset?: number } };
}

const WINDOWS_DRIVE_RE = /^[A-Za-z]:[\\/]/;
const SCHEME_RE = /^([A-Za-z][A-Za-z0-9+.-]*):/;

function decodeEntities(raw: string): string {
  return raw
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'");
}

function uniqueCandidates(raw: string): string[] {
  const out: string[] = [];
  const clean = raw.split(/[?#]/, 1)[0] ?? raw;
  try {
    const decoded = decodeURIComponent(clean);
    if (decoded && !/[\u0000-\u001f\u007f]/.test(decoded)) out.push(decoded);
  } catch {
    // Malformed % sequence; fall back to raw clean path.
  }
  if (clean && !out.includes(clean) && !/[\u0000-\u001f\u007f]/.test(clean)) {
    out.push(clean);
  }
  return out;
}

export function classifyImageTarget(rawTarget: string): {
  kind: InlineImageTargetKind;
  candidates: string[];
} {
  const trimmed = rawTarget.trim();
  if (!trimmed || /[\u0000-\u001f\u007f]/.test(trimmed)) {
    return { kind: 'unsafe', candidates: [] };
  }
  if (WINDOWS_DRIVE_RE.test(trimmed)) {
    return { kind: 'local', candidates: uniqueCandidates(trimmed) };
  }
  if (trimmed.startsWith('\\\\') || trimmed.startsWith('//')) {
    return { kind: 'local', candidates: uniqueCandidates(trimmed) };
  }
  const schemeMatch = SCHEME_RE.exec(trimmed);
  if (schemeMatch) {
    const scheme = schemeMatch[1]!.toLowerCase();
    if (scheme === 'http' || scheme === 'https') {
      return { kind: 'remote', candidates: [] };
    }
    if (scheme === 'file') {
      try {
        const parsed = new URL(trimmed);
        if (parsed.protocol !== 'file:') return { kind: 'unsafe', candidates: [] };
        const decodedPath = decodeURIComponent(parsed.pathname);
        if (/[\u0000-\u001f\u007f]/.test(decodedPath)) return { kind: 'unsafe', candidates: [] };
        if (parsed.hostname && parsed.hostname.toLowerCase() !== 'localhost') {
          return { kind: 'local', candidates: [`//${parsed.hostname}${decodedPath}`] };
        }
        if (/^\/[A-Za-z]:\//.test(decodedPath)) {
          return { kind: 'local', candidates: [decodedPath.slice(1)] };
        }
        return { kind: 'local', candidates: [decodedPath] };
      } catch {
        return { kind: 'local', candidates: [] };
      }
    }
    return { kind: 'unsafe', candidates: [] };
  }
  return { kind: 'local', candidates: uniqueCandidates(trimmed) };
}

function parseMdast(source: string): MdastNode {
  return fromMarkdown(source, {
    extensions: [gfm()],
    mdastExtensions: [gfmFromMarkdown()],
  }) as unknown as MdastNode;
}

/** Find `<img ...>` tags inside a single HTML AST node while skipping `<!-- ... -->` comments. */
function scanHtmlNodeImages(
  htmlValue: string,
  nodeStartOffset: number,
): Array<{ start: number; end: number; src: string; alt: string }> {
  const results: Array<{ start: number; end: number; src: string; alt: string }> = [];
  let i = 0;
  while (i < htmlValue.length) {
    if (htmlValue.startsWith('<!--', i)) {
      const close = htmlValue.indexOf('-->', i + 4);
      i = close === -1 ? htmlValue.length : close + 3;
      continue;
    }
    if (htmlValue[i] === '<' && /^<img(?=[\s/>])/i.test(htmlValue.slice(i, i + 6))) {
      let j = i + 4;
      let quote = '';
      while (j < htmlValue.length) {
        const ch = htmlValue[j]!;
        if (quote) {
          if (ch === quote) quote = '';
        } else if (ch === '"' || ch === "'") {
          quote = ch;
        } else if (ch === '>') {
          break;
        }
        j++;
      }
      if (j < htmlValue.length && htmlValue[j] === '>') {
        const rawTag = htmlValue.slice(i, j + 1);
        const attrRe = /([A-Za-z_:][-A-Za-z0-9_:.]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/g;
        let src = '';
        let alt = '';
        for (const m of rawTag.matchAll(attrRe)) {
          const name = m[1]!.toLowerCase();
          const val = decodeEntities(m[2] ?? m[3] ?? m[4] ?? '');
          if (name === 'src' && !src) src = val;
          if (name === 'alt' && !alt) alt = val;
        }
        if (src) {
          results.push({
            start: nodeStartOffset + i,
            end: nodeStartOffset + j + 1,
            src,
            alt,
          });
        }
        i = j + 1;
        continue;
      }
    }
    i++;
  }
  return results;
}

/**
 * Parse a Markdown document via CommonMark + GFM mdast and extract all local inline image nodes
 * in deterministic document order with exact source offsets, skipping code blocks, inline code,
 * and HTML comments.
 */
export function scanProgressInlineImages(
  markdown: string,
  parsed?: MdastNode,
): ProgressMarkdownScan {
  return scanInlineImages(markdown, 'progress', parsed);
}

/** Resolve the selected Markdown link from the stored reply, never from a client path. */
export function chatFileLinkAt(markdown: string, offset: number): string | undefined {
  const definitions = new Map<string, string>();
  let link: MdastNode | undefined;
  function visit(node: MdastNode) {
    if (
      node.type === 'definition' &&
      node.identifier &&
      node.url &&
      !definitions.has(node.identifier)
    )
      definitions.set(node.identifier, node.url);
    if (
      (node.type === 'link' || node.type === 'linkReference') &&
      node.position?.start?.offset === offset
    )
      link = node;
    node.children?.forEach(visit);
  }
  visit(parseMdast(markdown));
  const target = link?.url ?? (link?.identifier && definitions.get(link.identifier));
  if (!target || target.startsWith('#') || target.startsWith('?')) return;
  // Markdown renderers may encode the separator after a Windows drive letter.
  const path = classifyImageTarget(target.replace(/^([a-z]:)%5c/i, '$1/')).candidates[0];
  return path && WINDOWS_DRIVE_RE.test(path) ? path.replaceAll('\\', '/') : path;
}

export function scanChatInlineImages(markdown: string): ProgressMarkdownScan {
  if (!markdown.includes('![')) return { localImages: [], unsafeSpans: [], localDefinitions: [] };
  return scanInlineImages(
    markdown.includes('/.hh-attachments/') ? extractAttachmentViews(markdown).text : markdown,
    'chat',
  );
}

function scanInlineImages(
  markdown: string,
  mode: 'chat' | 'progress',
  parsed?: MdastNode,
): ProgressMarkdownScan {
  if (!/[!<\[]/.test(markdown)) return { localImages: [], unsafeSpans: [], localDefinitions: [] };

  const root = parsed ?? parseMdast(markdown);
  const definitions = new Map<string, RefDefinition>();
  const collectDefinitions = (node: MdastNode) => {
    if (node.type === 'code' || node.type === 'inlineCode') return;
    if (node.type === 'definition' && node.identifier && typeof node.url === 'string') {
      const start = node.position?.start?.offset;
      const end = node.position?.end?.offset;
      if (start !== undefined && end !== undefined && !definitions.has(node.identifier)) {
        // Expand end to include trailing newline so removed definitions leave no stray blank line.
        let fullEnd = end;
        if (markdown[fullEnd] === '\r') fullEnd++;
        if (markdown[fullEnd] === '\n') fullEnd++;
        definitions.set(node.identifier, {
          label: node.identifier,
          target: node.url,
          start,
          end: fullEnd,
        });
      }
      return;
    }
    for (const child of node.children ?? []) collectDefinitions(child);
  };
  collectDefinitions(root);

  const localImages: ParsedInlineImageNode[] = [];
  const unsafeSpans: Array<{ start: number; end: number; alt: string }> = [];
  const referencedLocalDefs = new Set<string>();

  const visit = (node: MdastNode) => {
    if (node.type === 'code' || node.type === 'inlineCode' || node.type === 'definition') return;
    const start = node.position?.start?.offset;
    const end = node.position?.end?.offset;

    if (
      node.type === 'image' &&
      typeof node.url === 'string' &&
      start !== undefined &&
      end !== undefined
    ) {
      const alt = (node.alt ?? '').trim();
      const classified = classifyImageTarget(node.url);
      if (classified.kind === 'local') {
        localImages.push({
          index: localImages.length,
          alt,
          rawTarget: node.url,
          candidates: classified.candidates,
          start,
          end,
          syntax: 'markdown',
        });
      } else if (classified.kind === 'unsafe') {
        unsafeSpans.push({ start, end, alt });
      }
      return;
    }

    if (
      node.type === 'imageReference' &&
      node.identifier &&
      start !== undefined &&
      end !== undefined
    ) {
      const def = definitions.get(node.identifier);
      if (def) {
        const alt = (node.alt ?? '').trim();
        const classified = classifyImageTarget(def.target);
        if (classified.kind === 'local') {
          referencedLocalDefs.add(def.label);
          localImages.push({
            index: localImages.length,
            alt,
            rawTarget: def.target,
            candidates: classified.candidates,
            start,
            end,
            syntax: 'reference',
            refLabel: def.label,
          });
        } else if (classified.kind === 'unsafe') {
          referencedLocalDefs.add(def.label);
          unsafeSpans.push({ start, end, alt });
        }
      }
      return;
    }

    if (
      mode === 'progress' &&
      node.type === 'html' &&
      typeof node.value === 'string' &&
      start !== undefined
    ) {
      for (const hit of scanHtmlNodeImages(node.value, start)) {
        const classified = classifyImageTarget(hit.src);
        if (classified.kind === 'local') {
          localImages.push({
            index: localImages.length,
            alt: hit.alt.trim(),
            rawTarget: hit.src,
            candidates: classified.candidates,
            start: hit.start,
            end: hit.end,
            syntax: 'html',
          });
        } else if (classified.kind === 'unsafe') {
          unsafeSpans.push({ start: hit.start, end: hit.end, alt: hit.alt.trim() });
        }
      }
      return;
    }

    for (const child of node.children ?? []) visit(child);
  };
  visit(root);

  const localDefinitions: RefDefinition[] = [];
  for (const [label, def] of definitions) {
    if (mode === 'chat' && !referencedLocalDefs.has(label)) continue;
    const classified = classifyImageTarget(def.target);
    if (
      referencedLocalDefs.has(label) ||
      classified.kind === 'local' ||
      classified.kind === 'unsafe'
    ) {
      localDefinitions.push(def);
    }
  }

  if (mode === 'chat') {
    // Uploaded files have their own authorization and presentation. Do not expose them through a second route.
    const images = [];
    for (const node of localImages) {
      if (
        node.candidates.some((candidate) => /(?:^|[\\/])\.hh-attachments[\\/]/i.test(candidate))
      ) {
        unsafeSpans.push({ start: node.start, end: node.end, alt: node.alt });
      } else {
        images.push({ ...node, index: images.length });
      }
    }
    return { localImages: images, unsafeSpans, localDefinitions };
  }
  return { localImages, unsafeSpans, localDefinitions };
}

function escapeMarkdownAlt(alt: string): string {
  return alt.replace(/\\/g, '\\\\').replace(/\[/g, '\\[').replace(/\]/g, '\\]');
}

export interface ProgressMarkdownScan {
  localImages: ParsedInlineImageNode[];
  unsafeSpans: Array<{ start: number; end: number; alt: string }>;
  localDefinitions: RefDefinition[];
}

/**
 * Project raw Markdown for client detail rendering WITHOUT modifying stored original Markdown.
 * Replaces ONLY matched local/unsafe image offset spans so surrounding Markdown is preserved verbatim.
 */
export function projectProgressMarkdownForClient(
  markdown: string,
  options: {
    progressId: string;
    hasTrustedSource: boolean;
    scan?: ProgressMarkdownScan;
    resolveAuthorized?: (candidates: readonly string[]) => boolean;
  },
): {
  content: string;
  inlineImages: ProgressInlineImageRef[];
} {
  return projectInlineImages(
    markdown,
    options.scan ?? scanProgressInlineImages(markdown),
    (node) => ({
      available:
        options.hasTrustedSource &&
        node.candidates.length > 0 &&
        (options.resolveAuthorized ? options.resolveAuthorized(node.candidates) : true),
      url: `/v1/goal-updates/v2/items/${encodeURIComponent(options.progressId)}/inline-images/${node.index}`,
    }),
  );
}

export function projectChatInlineImages(
  markdown: string,
  conversationId: string,
  messageId: string,
): string {
  return projectInlineImages(markdown, scanChatInlineImages(markdown), (node) => ({
    url: chatInlineImagePath(conversationId, messageId, node.index),
    available: true,
  })).content;
}

function projectInlineImages(
  markdown: string,
  { localImages, unsafeSpans, localDefinitions }: ProgressMarkdownScan,
  reference: (node: ParsedInlineImageNode) => { url: string; available: boolean },
) {
  if (localImages.length === 0 && unsafeSpans.length === 0 && localDefinitions.length === 0) {
    return { content: markdown, inlineImages: [] };
  }
  const inlineImages: ProgressInlineImageRef[] = [];
  const replacements: TextReplacement[] = [];
  for (const node of localImages) {
    const { available, url } = reference(node);
    inlineImages.push({
      index: node.index,
      url,
      alt: node.alt,
      available,
    });
    replacements.push({
      start: node.start,
      end: node.end,
      text: `![${escapeMarkdownAlt(node.alt)}](${url})`,
    });
  }

  for (const span of unsafeSpans) {
    replacements.push({
      start: span.start,
      end: span.end,
      text: span.alt,
    });
  }

  for (const def of localDefinitions) {
    replacements.push({
      start: def.start,
      end: def.end,
      text: '',
    });
  }

  replacements.sort((a, b) => a.start - b.start);
  let out = '';
  let cursor = 0;
  for (const rep of replacements) {
    if (rep.start < cursor) continue;
    out += markdown.slice(cursor, rep.start) + rep.text;
    cursor = rep.end;
  }
  out += markdown.slice(cursor);

  return {
    content: out,
    inlineImages,
  };
}

/** Extract clean inline text from an mdast node while excluding image paths & raw syntax. */
function mdastText(node: MdastNode, skipTables: boolean): string {
  if (node.type === 'code' || node.type === 'definition' || node.type === 'html') return '';
  if (node.type === 'table' && skipTables) return '';
  if (node.type === 'text' || node.type === 'inlineCode') return node.value ?? '';
  if (node.type === 'image' || node.type === 'imageReference') return node.alt ?? '';
  if (node.type === 'break') return ' ';
  const parts = (node.children ?? []).map((child) => mdastText(child, skipTables)).filter(Boolean);
  const sep =
    node.type === 'paragraph' ||
    node.type === 'heading' ||
    node.type === 'listItem' ||
    node.type === 'blockquote' ||
    node.type === 'root'
      ? ' '
      : '';
  return parts.join(sep);
}

function summarizeMdastTables(root: MdastNode): string {
  const summaries: string[] = [];
  const walk = (node: MdastNode) => {
    if (node.type === 'table') {
      const rows = (node.children ?? []).filter((c) => c.type === 'tableRow');
      const bodyRows = rows.length > 1 ? rows.slice(1) : rows;
      const rowTexts = bodyRows
        .map((row) =>
          (row.children ?? [])
            .map((cell) => mdastText(cell, false).replace(/\s+/g, ' ').trim())
            .filter(Boolean)
            .join(' · '),
        )
        .filter(Boolean);
      if (rowTexts.length > 0) summaries.push(rowTexts.join('；'));
      return;
    }
    for (const child of node.children ?? []) walk(child);
  };
  walk(root);
  return summaries.join('；');
}

/**
 * Build a short plain-text preview for feed cards via mdast + GFM:
 * never leaks local image paths or Markdown table pipes, preserves comparison symbols and inline code.
 */
function previewText(markdown: string, root?: MdastNode): string {
  if (!root) return markdown.replace(/\s+/g, ' ').trim();
  const prose = mdastText(root, true).replace(/\s+/g, ' ').trim();
  return prose || summarizeMdastTables(root).replace(/\s+/g, ' ').trim();
}

function plainProse(markdown: string) {
  return (
    !/^(?:\s{4}|\s{0,3}(?:[-+]|\d+[.)])\s)/.test(markdown) &&
    !/[\n\r\\`*_<>~!\[\]|&#]/.test(markdown)
  );
}

export function projectProgressPreviewText(markdown: string, maxChars = 180): string {
  const plain = previewText(markdown, plainProse(markdown) ? undefined : parseMdast(markdown));
  return shorten(plain, maxChars);
}

function shorten(plain: string, maxChars: number) {
  return plain.length <= maxChars ? plain : plain.slice(0, maxChars).trimEnd() + '…';
}

// Cache only deterministic text and offsets, never access decisions, file data or the AST.
export function createProgressProjection() {
  const cache = new Map<string, { plain: string; scan: ProgressMarkdownScan }>();
  return (markdown: string, limit: number) => {
    let data = cache.get(markdown);
    if (!data) {
      const root = plainProse(markdown) ? undefined : parseMdast(markdown);
      data = { plain: previewText(markdown, root), scan: scanProgressInlineImages(markdown, root) };
      if (markdown.length <= 4096) {
        if (cache.size >= 128) cache.delete(cache.keys().next().value!);
        cache.set(markdown, data);
      }
    }
    return { previewText: shorten(data.plain, limit), scan: data.scan };
  };
}
