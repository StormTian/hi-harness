import type { MemoryDateRange, MemoryQueryAnalysis } from '@hi-harness/contracts';

/**
 * Deterministic local-date buckets, half-open [from, to).
 * Relative words resolve only against an explicit anchor: the source message time when writing,
 * the request time when querying. Upload, ingestion and update times are never anchors.
 */

const DAY = 86_400_000;

export function usesRecallAgeWeight(type: string | null | undefined): boolean {
  return type === 'observation' || type === 'experience';
}

/** A seven-day grace period, then a 30-day half-life. */
export function recallAgeWeight(timestamp: string, now: number): number {
  const age = (now - Date.parse(timestamp)) / DAY;
  return Number.isFinite(age) ? 2 ** (-Math.max(0, age - 7) / 30) : 1;
}

const NUMERALS: Record<string, number> = {
  零: 0,
  一: 1,
  二: 2,
  两: 2,
  三: 3,
  四: 4,
  五: 5,
  六: 6,
  七: 7,
  八: 8,
  九: 9,
};
const WEEKDAYS: Record<string, number> = {
  一: 1,
  二: 2,
  三: 3,
  四: 4,
  五: 5,
  六: 6,
  日: 7,
  天: 7,
  '1': 1,
  '2': 2,
  '3': 3,
  '4': 4,
  '5': 5,
  '6': 6,
  '7': 7,
};

function number(text: string): number | undefined {
  if (/^\d{1,3}$/.test(text)) return Number(text);
  if (!/^[零一二两三四五六七八九十]{1,3}$/.test(text)) return undefined;
  if (!text.includes('十')) return text.length === 1 ? NUMERALS[text] : undefined;
  const [tens, ones] = text.split('十');
  const value = (tens ? NUMERALS[tens]! : 1) * 10 + (ones ? NUMERALS[ones]! : 0);
  return Number.isFinite(value) ? value : undefined;
}

function utc(date: string): number | undefined {
  const time = Date.parse(date + 'T00:00:00.000Z');
  return Number.isFinite(time) && new Date(time).toISOString().slice(0, 10) === date
    ? time
    : undefined;
}
const iso = (time: number) => new Date(time).toISOString().slice(0, 10);
const pad = (n: number) => String(n).padStart(2, '0');

function day(year: number, month: number, date: number): MemoryDateRange | undefined {
  const start = utc(`${year}-${pad(month)}-${pad(date)}`);
  return start === undefined
    ? undefined
    : { from: iso(start), to: iso(start + DAY), precision: 'day' };
}
function month(year: number, value: number): MemoryDateRange | undefined {
  if (value < 1 || value > 12) return undefined;
  const next = value === 12 ? `${year + 1}-01-01` : `${year}-${pad(value + 1)}-01`;
  return { from: `${year}-${pad(value)}-01`, to: next, precision: 'month' };
}
function year(value: number): MemoryDateRange | undefined {
  return value >= 1900 && value <= 2199
    ? { from: `${value}-01-01`, to: `${value + 1}-01-01`, precision: 'year' }
    : undefined;
}
function shift(anchor: string, days: number): string {
  return iso(utc(anchor)! + days * DAY);
}
/** Monday-based week containing anchor + offset weeks. */
function week(anchor: string, offset: number): MemoryDateRange {
  const weekday = new Date(utc(anchor)!).getUTCDay() || 7;
  const monday = shift(anchor, 1 - weekday + offset * 7);
  return { from: monday, to: shift(monday, 7), precision: 'week' };
}
function oneDay(date: string): MemoryDateRange {
  return { from: date, to: shift(date, 1), precision: 'day' };
}

/** The local calendar date of an ISO timestamp, as written in its own offset. */
export function localDate(timestamp: string | undefined): string | undefined {
  const date = timestamp?.slice(0, 10);
  return date && /^\d{4}-\d{2}-\d{2}$/.test(date) && utc(date) !== undefined ? date : undefined;
}
/** Local date of now on this host. */
export function today(now = new Date()): string {
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

/** Resolve one time literal. Returns undefined when the literal is ambiguous or needs a missing anchor. */
export function resolveTimeLiteral(raw: string, anchor?: string): MemoryDateRange | undefined {
  let text = raw.normalize('NFKC').trim().toLowerCase().replace(/\s+/g, ' ');
  // 「明天下午」「11月12日晚上」 name the same day as the date part.
  const dayPart = /^(.+?) ?(?:早上|早晨|上午|中午|下午|傍晚|晚上|夜里|夜间|凌晨)$/.exec(text);
  if (dayPart) text = dayPart[1]!;
  // 「A 至 B」 spans both ends when each resolves on its own.
  const span = /^(.+?) ?(?:至|到|~) ?(.+)$/.exec(text);
  if (span) {
    const from = resolveTimeLiteral(span[1]!, anchor),
      to = resolveTimeLiteral(span[2]!, anchor);
    if (!from || !to || to.to <= from.from) return undefined;
    return from.from === to.from && from.to === to.to
      ? from
      : { from: from.from, to: to.to, precision: 'range' };
  }
  // A deadline 「周四前」 is placed on its deadline; 「3天前」 is matched as a duration below.
  const deadline = /^(.+?)(?:之前|以前|前)$/.exec(text);
  if (
    deadline &&
    !/^(?:\d{1,3}|[零一二两三四五六七八九十]{1,3})个?(?:天|日|周|星期|月|年)$/.test(deadline[1]!)
  )
    return resolveTimeLiteral(deadline[1]!, anchor);
  // A timestamp names the local day as written in its own offset.
  let match =
    /^(\d{4})[-/.年](\d{1,2})[-/.月](\d{1,2})[日号]?(?:[ t]\d{1,2}[:点]\d{2}(?::\d{2}(?:\.\d+)?)?(?: ?(?:z|[+-]\d{2}:?\d{2}))?)?$/.exec(
      text,
    );
  if (match) return day(Number(match[1]), Number(match[2]), Number(match[3]));
  match = /^(\d{4})[-/年](\d{1,2})月?(?:份)?$/.exec(text);
  if (match) return month(Number(match[1]), Number(match[2]));
  match = /^(\d{4})年?$/.exec(text);
  if (match && (text.endsWith('年') || text.length === 4)) return year(Number(match[1]));
  if (!anchor || utc(anchor) === undefined) return undefined;
  const [anchorYear, anchorMonth] = anchor.split('-').map(Number) as [number, number];
  match = /^(\d{1,2})[月/.-](\d{1,2})[日号]?$/.exec(text);
  if (match) return day(anchorYear, Number(match[1]), Number(match[2]));
  match = /^(\d{1,2})月(?:份)?$/.exec(text);
  if (match) return month(anchorYear, Number(match[1]));
  const relative: Record<string, () => MemoryDateRange | undefined> = {
    今天: () => oneDay(anchor),
    今日: () => oneDay(anchor),
    today: () => oneDay(anchor),
    今晚: () => oneDay(anchor),
    今早: () => oneDay(anchor),
    tonight: () => oneDay(anchor),
    明早: () => oneDay(shift(anchor, 1)),
    明晚: () => oneDay(shift(anchor, 1)),
    昨天: () => oneDay(shift(anchor, -1)),
    昨日: () => oneDay(shift(anchor, -1)),
    昨晚: () => oneDay(shift(anchor, -1)),
    yesterday: () => oneDay(shift(anchor, -1)),
    'last night': () => oneDay(shift(anchor, -1)),
    前天: () => oneDay(shift(anchor, -2)),
    明天: () => oneDay(shift(anchor, 1)),
    tomorrow: () => oneDay(shift(anchor, 1)),
    后天: () => oneDay(shift(anchor, 2)),
    本周: () => week(anchor, 0),
    这周: () => week(anchor, 0),
    这星期: () => week(anchor, 0),
    本星期: () => week(anchor, 0),
    'this week': () => week(anchor, 0),
    上周: () => week(anchor, -1),
    上星期: () => week(anchor, -1),
    上礼拜: () => week(anchor, -1),
    'last week': () => week(anchor, -1),
    下周: () => week(anchor, 1),
    下星期: () => week(anchor, 1),
    'next week': () => week(anchor, 1),
    本月: () => month(anchorYear, anchorMonth),
    这个月: () => month(anchorYear, anchorMonth),
    'this month': () => month(anchorYear, anchorMonth),
    上个月: () =>
      anchorMonth === 1 ? month(anchorYear - 1, 12) : month(anchorYear, anchorMonth - 1),
    上月: () =>
      anchorMonth === 1 ? month(anchorYear - 1, 12) : month(anchorYear, anchorMonth - 1),
    'last month': () =>
      anchorMonth === 1 ? month(anchorYear - 1, 12) : month(anchorYear, anchorMonth - 1),
    下个月: () =>
      anchorMonth === 12 ? month(anchorYear + 1, 1) : month(anchorYear, anchorMonth + 1),
    下月: () =>
      anchorMonth === 12 ? month(anchorYear + 1, 1) : month(anchorYear, anchorMonth + 1),
    'next month': () =>
      anchorMonth === 12 ? month(anchorYear + 1, 1) : month(anchorYear, anchorMonth + 1),
    今年: () => year(anchorYear),
    'this year': () => year(anchorYear),
    去年: () => year(anchorYear - 1),
    'last year': () => year(anchorYear - 1),
    明年: () => year(anchorYear + 1),
    'next year': () => year(anchorYear + 1),
  };
  const named = relative[text];
  if (named) return named();
  // A bare 「周二」 in a message plans ahead: the next such day on or after the message day.
  match = /^(?:周|星期|礼拜)([一二三四五六日天1-7])$/.exec(text);
  if (match) {
    const weekday = new Date(utc(anchor)!).getUTCDay() || 7;
    return oneDay(shift(anchor, (WEEKDAYS[match[1]!]! - weekday + 7) % 7));
  }
  match = /^(上|下|本|这)个?(?:周|星期|礼拜)([一二三四五六日天1-7])$/.exec(text);
  if (match) {
    const offset = match[1] === '上' ? -1 : match[1] === '下' ? 1 : 0;
    return oneDay(shift(week(anchor, offset).from, WEEKDAYS[match[2]!]! - 1));
  }
  match = /^(\d{1,3}|[零一二两三四五六七八九十]{1,3})(?:个)?(天|日|周|星期|月|年)前$/.exec(text);
  if (match) {
    const n = number(match[1]!);
    if (n === undefined) return undefined;
    if (match[2] === '天' || match[2] === '日') return oneDay(shift(anchor, -n));
    if (match[2] === '周' || match[2] === '星期') return week(anchor, -n);
    if (match[2] === '月') {
      const total = anchorYear * 12 + anchorMonth - 1 - n;
      return month(Math.floor(total / 12), (total % 12) + 1);
    }
    return year(anchorYear - n);
  }
  match = /^(?:最近|近|过去)(\d{1,3}|[零一二两三四五六七八九十]{1,3})(?:天|日)$/.exec(text);
  if (match) {
    const n = number(match[1]!);
    return n ? { from: shift(anchor, 1 - n), to: shift(anchor, 1), precision: 'range' } : undefined;
  }
  return undefined;
}

const QUERY_TIME = new RegExp(
  [
    String.raw`\d{4}[-/.年]\d{1,2}[-/.月]\d{1,2}[日号]?`,
    String.raw`\d{4}[-/年]\d{1,2}月(?:份)?`,
    String.raw`\d{1,2}月\d{1,2}[日号]`,
    String.raw`(?:上|下|本|这)个?(?:周|星期|礼拜)[一二三四五六日天1-7]`,
    String.raw`(?:最近|近|过去)(?:\d{1,3}|[零一二两三四五六七八九十]{1,3})(?:天|日)`,
    String.raw`(?:\d{1,3}|[零一二两三四五六七八九十]{1,3})个?(?:天|日|周|星期|月|年)前`,
    '今天|今日|今晚|今早|昨天|昨日|昨晚|前天|明天|明早|明晚|后天',
    '本周|这周|这星期|本星期|上周|上星期|上礼拜|下周|下星期',
    '本月|这个月|上个月|上月|下个月|下月|今年|去年|明年',
    String.raw`\d{4}年`,
    String.raw`\d{1,2}月(?:份)?`,
    'today|yesterday|tomorrow|last night',
    '(?:this|last|next) (?:week|month|year)',
  ].join('|'),
  'iu',
);
const CURRENT = /现在|当前|目前|如今|最新|现行|now\b|current|latest/iu;
const HISTORY = /之前|以前|原来|原先|历史|变更|改过|旧的|改成|previous|history|changed|used to/iu;
const CAUSAL = /为什么|为何|为啥|原因|导致|怎么会|因为|\bwhy\b|\bcause/iu;

/** Deterministic query understanding: time window and intent flags, no model call. */
export function analyzeQuery(
  query: string,
  options: { now?: string; timeWindow?: { from: string; to: string } } = {},
): MemoryQueryAnalysis {
  const text = query.normalize('NFKC');
  const history = HISTORY.test(text);
  const analysis: MemoryQueryAnalysis = {
    current: CURRENT.test(text) && !history,
    history,
    causal: CAUSAL.test(text),
  };
  if (options.timeWindow) {
    analysis.timeWindow = { ...options.timeWindow, precision: 'range', source: 'request' };
    return analysis;
  }
  const literal = QUERY_TIME.exec(text)?.[0];
  const anchor = localDate(options.now) ?? today();
  const range = literal ? resolveTimeLiteral(literal, anchor) : undefined;
  if (literal && range) analysis.timeWindow = { ...range, source: 'query', literal };
  return analysis;
}

export function overlaps(
  range: Pick<MemoryDateRange, 'from' | 'to'>,
  window: Pick<MemoryDateRange, 'from' | 'to'>,
): boolean {
  return range.from < window.to && window.from < range.to;
}
export function contains(window: Pick<MemoryDateRange, 'from' | 'to'>, date: string): boolean {
  return window.from <= date && date < window.to;
}
/** Days between the midpoints of two ranges. */
export function distanceDays(
  a: Pick<MemoryDateRange, 'from' | 'to'>,
  b: Pick<MemoryDateRange, 'from' | 'to'>,
): number {
  const mid = (r: Pick<MemoryDateRange, 'from' | 'to'>) => (utc(r.from)! + utc(r.to)!) / 2;
  return Math.abs(mid(a) - mid(b)) / DAY;
}
