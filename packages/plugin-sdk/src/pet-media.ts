import { petAssetsMaxBytes } from '@hi-harness/contracts';
import sax from 'sax';

const svgNamespace = 'http://www.w3.org/2000/svg';
const shapes = new Set(['g', 'path', 'rect', 'circle', 'ellipse', 'line', 'polyline', 'polygon']);
const numbers = new Set([
  'x',
  'y',
  'x1',
  'y1',
  'x2',
  'y2',
  'cx',
  'cy',
  'r',
  'rx',
  'ry',
  'width',
  'height',
  'opacity',
  'fill-opacity',
  'stroke-opacity',
  'stroke-width',
]);
const scalar = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i;
const list = /^[\d\s,.+eE-]+$/;

function validSvgAttribute(key: string, value: string): boolean {
  if (numbers.has(key)) return scalar.test(value) && Number.isFinite(Number(value));
  switch (key) {
    case 'fill':
    case 'stroke':
      return /^(?:#[\da-f]{3,4}|#[\da-f]{6}|#[\da-f]{8}|[a-z]+)$/i.test(value);
    case 'fill-rule':
      return value === 'nonzero' || value === 'evenodd';
    case 'stroke-linecap':
      return ['butt', 'round', 'square'].includes(value);
    case 'stroke-linejoin':
      return ['miter', 'round', 'bevel'].includes(value);
    case 'd':
      return /^[MmZzLlHhVvCcSsQqTtAaEe\d+.,\s-]+$/.test(value);
    case 'points':
      return list.test(value);
    case 'transform':
      return /^(?:(?:matrix|translate|scale|rotate|skewX|skewY)\s*\([\d\s,.+eE-]+\)\s*)+$/.test(
        value.trim(),
      );
    default:
      return false;
  }
}

/** Portable static geometry only. No XML entity definitions, active content or external resources. */
export function validatePetSvg(bytes: Uint8Array, width: number, height: number): void {
  function invalid(): never {
    throw new Error('Invalid Pet SVG');
  }
  if (bytes.length > 1024 * 1024) invalid();
  const source = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  const xml = source.replace(
    /^<\?xml\s+version\s*=\s*(["'])1\.0\1(?:\s+encoding\s*=\s*(["'])UTF-8\2)?(?:\s+standalone\s*=\s*(["'])(?:yes|no)\3)?\s*\?>/i,
    '',
  );
  const parser = sax.parser(true, { xmlns: false, noscript: true });
  let depth = 0,
    nodes = 0;
  parser.onerror = invalid;
  parser.ondoctype = invalid;
  parser.onsgmldeclaration = invalid;
  parser.onprocessinginstruction = invalid;
  parser.onopencdata = invalid;
  parser.ontext = (text) => {
    if (text.trim()) invalid();
  };
  parser.onopentag = (tag) => {
    const root = depth === 0;
    if ((root && nodes !== 0) || ++depth > 32 || ++nodes > 4096) invalid();
    if (root) {
      if (
        tag.name !== 'svg' ||
        tag.attributes.xmlns !== svgNamespace ||
        !/^\d+$/.test(String(tag.attributes.width ?? '')) ||
        Number(tag.attributes.width) !== width ||
        !/^\d+$/.test(String(tag.attributes.height ?? '')) ||
        Number(tag.attributes.height) !== height
      )
        invalid();
    } else if (!shapes.has(tag.name)) invalid();
    for (const [key, value] of Object.entries(tag.attributes)) {
      if (typeof value !== 'string') invalid();
      if (root && key === 'xmlns') continue;
      if (root && key === 'viewBox') {
        const values = value.trim().split(/[\s,]+/);
        if (
          values.length !== 4 ||
          !values.every((n) => scalar.test(n) && Number.isFinite(Number(n))) ||
          Number(values[2]) <= 0 ||
          Number(values[3]) <= 0
        )
          invalid();
      } else if (!validSvgAttribute(key, value)) invalid();
    }
  };
  parser.onclosetag = () => {
    depth--;
  };
  parser.write(xml).close();
  if (!nodes || depth !== 0) invalid();
}

function invalidGif(): never {
  throw new Error('Invalid Pet GIF');
}

/** Validate the bounded LZW dictionary and decoded pixel count without allocating a raster. */
function checkGifCodes(data: Uint8Array, minBits: number, pixels: number, colors: number): void {
  const clear = 1 << minBits,
    end = clear + 1;
  const lengths = new Uint16Array(4096);
  lengths.fill(1, 0, clear);
  let bits = minBits + 1,
    next = end + 1,
    previous = 0,
    produced = 0,
    bit = 0;
  while (bit + bits <= data.length * 8) {
    const byte = bit >>> 3;
    const word = data[byte]! | ((data[byte + 1] ?? 0) << 8) | ((data[byte + 2] ?? 0) << 16);
    const code = (word >>> (bit & 7)) & ((1 << bits) - 1);
    bit += bits;
    if (code === clear) {
      bits = minBits + 1;
      next = end + 1;
      previous = 0;
      continue;
    }
    if (code === end) {
      if (produced !== pixels) invalidGif();
      return;
    }
    if (code > next || (!previous && code >= clear) || (code < clear && code >= colors))
      invalidGif();
    const length = code === next ? previous + 1 : lengths[code]!;
    produced += length;
    if (produced > pixels) invalidGif();
    if (previous && next < 4096) {
      lengths[next++] = previous + 1;
      if (next === 1 << bits && bits < 12) bits++;
    }
    previous = length;
  }
  invalidGif();
}

/** GIF frames occupy logical timeline slots. Each image descriptor may be a canvas subrectangle. */
export function validatePetGif(
  bytes: Uint8Array,
  width: number,
  height: number,
  frames: number | undefined,
  rows: number,
): void {
  const limit = Math.min(256, Math.floor(16_000_000 / (width * height)));
  const data = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (
    data.length > petAssetsMaxBytes ||
    data.length < 14 ||
    rows !== 1 ||
    (frames !== undefined && frames > limit) ||
    !['GIF87a', 'GIF89a'].includes(data.toString('latin1', 0, 6)) ||
    data.readUInt16LE(6) !== width ||
    data.readUInt16LE(8) !== height
  )
    invalidGif();
  const globalColors = data[10]! & 128 ? 2 << (data[10]! & 7) : 0;
  let offset = 13 + globalColors * 3,
    count = 0,
    blocks = 0;
  const compressed = Buffer.allocUnsafe(data.length);
  function skip(n: number) {
    const start = offset;
    offset += n;
    if (offset > data.length) invalidGif();
    return start;
  }
  function subBlocks(copy: boolean) {
    let written = 0;
    for (;;) {
      const n = data[skip(1)]!;
      if (!n) return written;
      if (++blocks > 65536) invalidGif();
      const p = skip(n);
      if (copy) data.copy(compressed, written, p, p + n);
      written += n;
    }
  }
  while (offset < data.length) {
    if (++blocks > 65536) invalidGif();
    const tag = data[skip(1)];
    if (tag === 0x3b) {
      if (offset !== data.length || count === 0 || (frames !== undefined && count !== frames))
        invalidGif();
      return;
    }
    if (tag === 0x21) {
      const label = data[skip(1)];
      if (label === 0xf9) {
        const p = skip(6);
        if (data[p] !== 4 || data[p + 1]! >>> 2 > 3 || data[p + 5] !== 0) invalidGif();
      } else if (label === 0xff) {
        if (data[skip(12)] !== 11) invalidGif();
        subBlocks(false);
      } else if (label === 0xfe) subBlocks(false);
      else invalidGif();
      continue;
    }
    if (tag !== 0x2c || ++count > (frames ?? limit)) invalidGif();
    const p = skip(9);
    const w = data.readUInt16LE(p + 4),
      h = data.readUInt16LE(p + 6),
      flags = data[p + 8]!;
    if (
      !w ||
      !h ||
      data.readUInt16LE(p) + w > width ||
      data.readUInt16LE(p + 2) + h > height ||
      flags & 24
    )
      invalidGif();
    const localColors = flags & 128 ? 2 << (flags & 7) : 0;
    const colors = localColors || globalColors;
    if (!colors) invalidGif();
    skip(3 * localColors);
    const minBits = data[skip(1)]!;
    if (minBits < 2 || minBits > 8) invalidGif();
    const length = subBlocks(true);
    checkGifCodes(compressed.subarray(0, length), minBits, w * h, colors);
  }
  invalidGif();
}
