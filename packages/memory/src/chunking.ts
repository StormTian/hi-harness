import { randomUUID } from 'node:crypto';
import { fromMarkdown } from 'mdast-util-from-markdown';
import { gfmFromMarkdown } from 'mdast-util-gfm';
import { gfm } from 'micromark-extension-gfm';
import { ApplicationError, type ChunkingOptions, type MemoryFormat } from '@hi-harness/contracts';
import type { StoredMemoryChunk } from './memory-api.js';

interface MarkdownNode {
  type: string;
  depth?: number;
  lang?: string;
  children?: MarkdownNode[];
  position?: { start: { offset?: number }; end: { offset?: number } };
}
interface Range {
  start: number;
  end: number;
  contextText?: string;
}
const count = (text: string) => Array.from(text).length;

/** Versioned, deterministic Chinese bigrams plus intact and component identifiers. */
export function tokenizeMemoryText(text: string): string[] {
  const terms = new Set<string>();
  for (const match of text
    .normalize('NFKC')
    .toLowerCase()
    .matchAll(/[\p{Script=Han}]+|(?:(?!\p{Script=Han})[\p{L}\p{N}_])+/gu)) {
    const word = match[0];
    if (/\p{Script=Han}/u.test(word)) {
      const chars = Array.from(word);
      if (chars.length === 1) terms.add(word);
      for (let i = 0; i + 1 < chars.length; i++) terms.add(chars[i]! + chars[i + 1]!);
    } else {
      terms.add(word);
      for (const part of word.split('_')) if (part) terms.add(part);
    }
  }
  // Keep versions, dates and codes whole as well (1.8, 2026-11-10, nx-71n, dataset:206):
  // their parts alone cannot tell 1.8 from 1.9 or the 15th from the 16th.
  for (const match of text
    .normalize('NFKC')
    .toLowerCase()
    .matchAll(
      /(?:(?!\p{Script=Han})[\p{L}\p{N}_])+(?:[.:/-](?:(?!\p{Script=Han})[\p{L}\p{N}_])+)+/gu,
    ))
    if (match[0].length <= 128) terms.add(match[0]);
  return [...terms];
}

function windows(
  content: string,
  range: Range,
  maxChars: number,
  overlapChars: number,
  structural: boolean,
): Range[] {
  const offsets = [range.start];
  for (const point of content.slice(range.start, range.end))
    offsets.push(offsets.at(-1)! + point.length);
  const result: Range[] = [];
  let index = 0;
  while (index < offsets.length - 1) {
    let endIndex = Math.min(index + maxChars, offsets.length - 1);
    if (structural && endIndex < offsets.length - 1) {
      for (let candidate = endIndex; candidate > index + Math.floor(maxChars / 2); candidate--) {
        if (/[\n。！？.!?]/u.test(content.slice(offsets[candidate - 1]!, offsets[candidate]!))) {
          endIndex = candidate;
          break;
        }
      }
    }
    result.push({ ...range, start: offsets[index]!, end: offsets[endIndex]! });
    if (result.length > 512) throw new ApplicationError('too_large', 'memory_chunk_limit');
    if (endIndex === offsets.length - 1) break;
    index = Math.max(index + 1, endIndex - overlapChars);
  }
  return result;
}

function frontmatterEnd(content: string): number {
  if (!/^---[ \t]*\r?\n/.test(content)) return 0;
  const close = /^(?:---|\.\.\.)[ \t]*(?:\r?\n|$)/gm;
  close.lastIndex = content.indexOf('\n') + 1;
  const match = close.exec(content);
  return match ? match.index + match[0].length : 0;
}

/** Chunks always refer to untouched source text; contextText is never a quote. */
export function chunkMemory(
  input: { content: string; format: MemoryFormat; title?: string },
  options: Required<ChunkingOptions>,
): StoredMemoryChunk[] {
  const { content } = input;
  const strategy =
    options.strategy === 'auto'
      ? input.format === 'markdown'
        ? 'markdown'
        : 'recursive'
      : options.strategy;
  const chunks: StoredMemoryChunk[] = [];
  const add = (range: Range, headingPath: readonly string[]) => {
    if (!content.slice(range.start, range.end).trim()) return;
    if (chunks.length >= 512) throw new ApplicationError('too_large', 'memory_chunk_limit');
    const text = content.slice(range.start, range.end);
    const headingTerms = tokenizeMemoryText(
      [input.title, ...headingPath].filter(Boolean).join(' '),
    );
    chunks.push({
      chunkId: 'mc_' + randomUUID(),
      content: text,
      sourceSpan: { start: range.start, end: range.end },
      headingPath: [...headingPath],
      ...(range.contextText ? { contextText: range.contextText } : {}),
      searchTitle: headingTerms.join(' '),
      searchText: tokenizeMemoryText([range.contextText, text].filter(Boolean).join(' ')).join(' '),
    });
  };
  if (strategy !== 'markdown') {
    for (const range of windows(
      content,
      { start: 0, end: content.length },
      options.maxChars,
      options.overlapChars,
      strategy === 'recursive',
    ))
      add(range, []);
  } else {
    const frontEnd = frontmatterEnd(content);
    if (frontEnd)
      for (const range of windows(
        content,
        { start: 0, end: frontEnd, contextText: 'Markdown frontmatter' },
        options.maxChars,
        options.overlapChars,
        true,
      ))
        add(range, []);
    // Mask frontmatter while preserving UTF-16 offsets and line endings for the parser.
    const body = content.slice(0, frontEnd).replace(/[^\r\n]/g, ' ') + content.slice(frontEnd);
    const root = fromMarkdown(body, {
      extensions: [gfm()],
      mdastExtensions: [gfmFromMarkdown()],
    }) as unknown as MarkdownNode;
    const headings: { depth: number; text: string }[] = [];
    let pending: Range | undefined;
    const flush = () => {
      if (pending)
        add(
          pending,
          headings.map((heading) => heading.text),
        );
      pending = undefined;
    };
    for (const node of root.children ?? []) {
      const start = node.position?.start.offset;
      const end = node.position?.end.offset;
      if (start === undefined || end === undefined) continue;
      if (node.type === 'heading') {
        flush();
        const depth = node.depth!;
        while (headings.length && headings.at(-1)!.depth >= depth) headings.pop();
        // A heading's source spelling is metadata, not a rewritten source fragment.
        const label = content
          .slice(start, end)
          .replace(/^#{1,6}\s*/, '')
          .replace(/\s+#+\s*$/, '')
          .replace(/\r?\n(?:=+|-+)\s*$/, '')
          .trim();
        headings.push({ depth, text: label });
      }
      const range = { start, end };
      if (count(content.slice(start, end)) > options.maxChars) {
        flush();
        let contextText: string | undefined;
        if (node.type === 'code' && node.lang) contextText = '代码语言: ' + node.lang;
        if (node.type === 'table') {
          const first = node.children?.[0]?.position?.end.offset;
          if (first !== undefined) contextText = content.slice(start, first);
        }
        // Tables/list items prefer their row/item boundaries before the generic fallback.
        if (node.type === 'table' || node.type === 'list') {
          for (const child of node.children ?? []) {
            const childStart = child.position?.start.offset;
            const childEnd = child.position?.end.offset;
            if (childStart === undefined || childEnd === undefined) continue;
            const parent =
              node.type === 'list'
                ? content.slice(
                    childStart,
                    content.indexOf('\n', childStart) >= 0
                      ? Math.min(content.indexOf('\n', childStart), childEnd)
                      : childEnd,
                  )
                : contextText;
            for (const part of windows(
              content,
              { start: childStart, end: childEnd, ...(parent ? { contextText: parent } : {}) },
              options.maxChars,
              options.overlapChars,
              true,
            ))
              add(
                part,
                headings.map((heading) => heading.text),
              );
          }
        } else {
          for (const part of windows(
            content,
            { ...range, ...(contextText ? { contextText } : {}) },
            options.maxChars,
            options.overlapChars,
            true,
          ))
            add(
              part,
              headings.map((heading) => heading.text),
            );
        }
      } else if (pending && count(content.slice(pending.start, end)) <= options.maxChars)
        pending.end = end;
      else {
        flush();
        pending = range;
      }
    }
    flush();
  }
  if (chunks.length > 512) throw new ApplicationError('too_large', 'memory_chunk_limit');
  return chunks;
}
