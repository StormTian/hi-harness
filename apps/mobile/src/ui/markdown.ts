import { Lexer, Marked, type Links, type MarkedToken, type Token, type Tokens } from 'marked';
import markedCjkFriendly from 'marked-cjk-friendly';

const markdown = new Marked({ gfm: true, breaks: true }, markedCjkFriendly());

export type MarkdownBlock =
  | { type: 'heading'; level: number; text: string }
  | { type: 'code'; language: string; code: string }
  | { type: 'blockquote'; raw: string; blocks: MarkdownBlock[] }
  | { type: 'list'; raw: string; items: { marker: string; blocks: MarkdownBlock[] }[] }
  | {
      type: 'table';
      raw: string;
      headers: string[];
      rows: string[][];
      align: Tokens.Table['align'];
    }
  | { type: 'hr' }
  | { type: 'paragraph'; text: string };

// Ignore pipes inside inline code and escaped separators, including the outer cells.
function splitRow(line: string) {
  const cells: string[] = [];
  const row = line.trim();
  let cell = '';
  let endOfCode = -1;
  for (let i = 0; i < row.length; i++) {
    const ch = row[i]!;
    if (ch === '\\' && i + 1 < row.length && (i > endOfCode || row[i + 1] === '|')) {
      const next = row[++i]!;
      cell += next === '|' ? next : '\\' + next;
    } else if (i > endOfCode && ch === '`') {
      const ticks = row.slice(i).match(/^`+/)![0];
      const close = row.indexOf(ticks, i + ticks.length);
      if (close >= 0) endOfCode = close + ticks.length - 1;
      cell += ticks;
      i += ticks.length - 1;
    } else if (i > endOfCode && ch === '|') {
      if (i > 0) cells.push(cell.trim());
      cell = '';
    } else cell += ch;
  }
  if (cell || !row.endsWith('|')) cells.push(cell.trim());
  return cells;
}

function blocksFromTokens(tokens: Token[]): MarkdownBlock[] {
  const blocks: MarkdownBlock[] = [];
  for (const token of tokens as MarkedToken[]) {
    switch (token.type) {
      case 'heading':
        blocks.push({ type: 'heading', level: token.depth, text: token.text });
        break;
      case 'code':
        blocks.push({ type: 'code', language: token.lang ?? '', code: token.text });
        break;
      case 'hr':
        blocks.push({ type: 'hr' });
        break;
      case 'blockquote':
        blocks.push({ type: 'blockquote', raw: token.raw, blocks: blocksFromTokens(token.tokens) });
        break;
      case 'list': {
        const items = token.items.map((item, i) => {
          const number = token.ordered ? Number(token.start) + i + '.' : '';
          const checkbox = item.task ? (item.checked ? '☑' : '☐') : '';
          return {
            marker: [number, checkbox].filter(Boolean).join(' ') || '•',
            blocks: blocksFromTokens(item.tokens),
          };
        });
        blocks.push({ type: 'list', raw: token.raw, items });
        break;
      }
      case 'table': {
        // GFM splits unescaped pipes in code spans. Preserve those cells in chat tables.
        const [first, , ...lines] = token.raw.trimEnd().split('\n');
        const headers = splitRow(first!);
        const rows = lines.map((line) => {
          const cells = splitRow(line);
          return headers.map((_, column) => cells[column] ?? '');
        });
        blocks.push({ type: 'table', raw: token.raw, headers, rows, align: token.align });
        break;
      }
      case 'paragraph': {
        // In loose lists Marked puts the checkbox inside the first paragraph
        // and includes its raw marker in the text. The list draws it separately.
        const first = token.tokens[0];
        blocks.push({
          type: 'paragraph',
          text: first?.type === 'checkbox' ? token.text.slice(first.raw.length) : token.text,
        });
        break;
      }
      case 'def':
      case 'space':
      case 'checkbox':
        break;
      default:
        blocks.push({ type: 'paragraph', text: 'text' in token ? token.text : token.raw });
    }
  }
  return blocks;
}

export function parseMarkdownDocument(source: string) {
  // Keep definitions local to the reply for deferred inline rendering, including
  // references that precede their definition or occur in nested blocks.
  const lexer = new Lexer(markdown.defaults);
  const blocks = blocksFromTokens(lexer.blockTokens(source.replace(/\r\n?/g, '\n')));
  const links = lexer.tokens.links;
  return { blocks, links: Object.keys(links).length ? links : undefined };
}

export function parseMarkdownBlocks(source: string): MarkdownBlock[] {
  return parseMarkdownDocument(source).blocks;
}

type InlineToken =
  | { kind: 'text' | 'code'; value: string }
  | { kind: 'bold' | 'italic' | 'strike'; children: InlineToken[] }
  | { kind: 'file'; label: InlineToken[]; path: string; filename: string }
  | { kind: 'link'; label: InlineToken[]; url: string };

// A path in Markdown is a reference on the host, never a URL to open on the phone.
function linkToken(token: Tokens.Link): InlineToken {
  const label = inlineTokens(token.tokens);
  const plain: InlineToken = { kind: 'text', value: token.text };
  const raw = token.href
    .trim()
    .replace(/^<(.+)>$/, '$1')
    .replace(/\\([()])/g, '$1');
  if (/^https?:\/\//i.test(raw)) {
    return /^https?:\/\/[^\s@\\/?#]+(?:[/?#][^\s\\]*)?$/i.test(raw)
      ? { kind: 'link', label, url: raw }
      : plain;
  }
  try {
    const local = raw.replace(/^file:\/\/(?:localhost)?(\/[^/].*)$/i, (_, pathname: string) =>
      pathname.replace(/^\/([a-z]:\/)/i, '$1'),
    );
    const path = decodeURIComponent(local).replace(/\\/g, '/');
    if (/^(?:\/\/|\/v1\/|#)|[\x00-\x1f\x7f]/.test(path)) return plain;
    if (/^[a-z][a-z+.\d-]*:/i.test(path) && !/^[a-z]:\//i.test(path)) return plain;
    const filename = path.slice(path.lastIndexOf('/') + 1);
    if (!filename || (!path.includes('/') && !/\.[\w-]+(?:#L\d+|:\d+)?$/.test(filename)))
      return plain;
    return {
      kind: 'file',
      label,
      path,
      filename: filename.replace(
        /#L(\d+)(?:-L?(\d+))?$/,
        (_, a, b) => ':' + a + (b ? '-' + b : ''),
      ),
    };
  } catch {
    return plain;
  }
}

// Only a unique, exact path from the current conversation may resolve to an artifact.
export function linkedArtifact<T extends { path?: string | undefined }>(
  path: string,
  artifacts: readonly T[],
) {
  const matches = artifacts.filter((item) => item.path?.replace(/\\/g, '/') === path);
  return matches.length === 1 ? matches[0] : undefined;
}

function inlineTokens(tokens: Token[]): InlineToken[] {
  return (tokens as MarkedToken[]).map((token): InlineToken => {
    switch (token.type) {
      case 'strong':
      case 'em':
      case 'del':
        return {
          kind: token.type === 'strong' ? 'bold' : token.type === 'em' ? 'italic' : 'strike',
          children: inlineTokens(token.tokens),
        };
      case 'codespan':
        return { kind: 'code', value: token.text };
      case 'link':
        return linkToken(token);
      case 'br':
        return { kind: 'text', value: '\n' };
      case 'html':
        return { kind: 'text', value: /^<br\s*\/?>$/i.test(token.raw) ? '\n' : token.raw };
      default:
        return { kind: 'text', value: 'text' in token ? token.text : token.raw };
    }
  });
}

export function tokenizeInline(text: string, links?: Links): InlineToken[] {
  const lexer = new Lexer(markdown.defaults);
  if (links) lexer.tokens.links = links;
  return inlineTokens(lexer.inlineTokens(text));
}

export function tableColumns(headers: string[], rows: string[][], width: number) {
  const minimums = headers.map((header, i) =>
    header.includes('![') || rows.some((row) => row[i]?.includes('![')) ? 168 : 104,
  );
  const extra = Math.max(0, width - 2 - minimums.reduce((sum, min) => sum + min, 0));
  return minimums.map((min) => min + extra / headers.length);
}

// The last streamed block can change as its closing delimiter arrives.
export function sameBlock(a: MarkdownBlock, b: MarkdownBlock) {
  if (a === b) return true;
  switch (a.type) {
    case 'heading':
      return b.type === 'heading' && a.level === b.level && a.text === b.text;
    case 'code':
      return b.type === 'code' && a.language === b.language && a.code === b.code;
    case 'hr':
      return b.type === 'hr';
    case 'paragraph':
      return b.type === 'paragraph' && a.text === b.text;
    case 'blockquote':
    case 'list':
    case 'table':
      return b.type === a.type && a.raw === b.raw;
  }
}
