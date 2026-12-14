import { resolve } from 'node:path';
import { hostTimezone } from '@hi-harness/contracts';
import { readLocalConfigText } from '@hi-harness/fs';

function languageTag(value: unknown) {
  if (typeof value !== 'string') return undefined;
  try {
    const locale = new Intl.Locale(value);
    return locale.language && locale.language !== 'und' ? locale.toString() : undefined;
  } catch {
    return undefined;
  }
}

function timeZone(value: unknown) {
  if (typeof value !== 'string' || !value) return undefined;
  try {
    return new Intl.DateTimeFormat('en', { timeZone: value }).resolvedOptions().timeZone;
  } catch {
    return undefined;
  }
}

// Device metadata must come from the desktop, never from the server's locale.
async function readSnapshot(path: string) {
  try {
    const text = await readLocalConfigText(path, { optional: true, maxBytes: 2048 });
    const raw: unknown = text ? JSON.parse(text) : null;
    if (!raw || typeof raw !== 'object') return;
    const env: {
      interfaceLanguage?: unknown;
      systemLanguage?: unknown;
      timeZone?: unknown;
      operatingSystem?: unknown;
    } = raw;
    // The Windows WebView can reload in the new language without restarting its Runtime.
    // Read the same preference used to render the page, inside the existing snapshot deadline.
    if (env.operatingSystem === 'Windows') {
      const saved = await readLocalConfigText(resolve(path, '../../desktop-language'), {
        optional: true,
        maxBytes: 2048,
      });
      env.interfaceLanguage = saved === 'en' ? 'en' : 'zh-CN';
    }
    return env;
  } catch {
    return;
  }
}

async function deviceEnvironment(path?: string) {
  let deadline: ReturnType<typeof setTimeout> | undefined;
  return path
    ? await Promise.race([
        readSnapshot(path),
        new Promise<undefined>((resolve) => {
          deadline = setTimeout(() => resolve(undefined), 3000);
        }),
      ]).finally(() => clearTimeout(deadline))
    : undefined;
}

function displayLanguage(
  env: Awaited<ReturnType<typeof deviceEnvironment>>,
): 'en' | 'zh-CN' | undefined {
  return env?.interfaceLanguage === 'en' || env?.interfaceLanguage === 'zh-CN'
    ? env.interfaceLanguage
    : undefined;
}

export async function readAppDisplayLanguage(path: string) {
  return displayLanguage(await deviceEnvironment(path)) ?? 'en';
}

export async function readDeviceOperatingSystem(
  path?: string,
): Promise<'macOS' | 'Windows' | undefined> {
  const env = await deviceEnvironment(path);
  return env?.operatingSystem === 'macOS' || env?.operatingSystem === 'Windows'
    ? env.operatingSystem
    : undefined;
}

function chineseDay(day: number) {
  const digits = ['零', '一', '二', '三', '四', '五', '六', '七', '八', '九'];
  if (day <= 10) return '初' + (day === 10 ? '十' : digits[day]!);
  if (day < 20) return '十' + digits[day - 10]!;
  if (day === 20) return '二十';
  if (day < 30) return '廿' + digits[day - 20]!;
  return '三十';
}

/** A displayable IANA time zone for the snapshot, falling back to the host. */
function resolvedTimezone(value: unknown) {
  const candidate = timeZone(value) ?? hostTimezone();
  try {
    new Intl.DateTimeFormat('en', { timeZone: candidate });
    return candidate;
  } catch {
    return 'UTC';
  }
}

/**
 * Numeric UTC offset for the rendered instant, e.g. UTC+08:00. It lives in the
 * static device-environment block so a host-local fallback (headless runtime,
 * missing or invalid device snapshot) is never read as the user's own time,
 * without repeating the offset on every turn.
 */
function utcOffset(timezone: string, instant: Date) {
  let name: string | undefined;
  try {
    name = new Intl.DateTimeFormat('en-US', {
      timeZone: timezone,
      timeZoneName: 'longOffset',
    })
      .formatToParts(instant)
      .find((part) => part.type === 'timeZoneName')?.value;
  } catch {
    name = undefined;
  }
  return !name || name === 'GMT' ? 'UTC+00:00' : 'UTC' + name.replace(/^GMT/, '');
}

/**
 * Render the compact wall-clock tag injected once per agent loop by the runtime.
 * Seconds are omitted to keep the tag small, and the lunar date keeps Chinese
 * users aligned with the calendar used in everyday conversation. The time zone
 * (including its numeric UTC offset) is stated once in the static device
 * environment block instead of repeating it on every turn.
 */
export async function renderCurrentTime(path?: string, now = Date.now()) {
  const env = await deviceEnvironment(path);
  const timezone = resolvedTimezone(env?.timeZone);
  const instant = new Date(now);
  const stamp = new Intl.DateTimeFormat('sv-SE', {
    timeZone: timezone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).format(instant);
  const systemLanguage = languageTag(env?.systemLanguage);
  const chinese = env?.interfaceLanguage === 'zh-CN' || systemLanguage?.startsWith('zh');
  const weekday = new Intl.DateTimeFormat(chinese ? 'zh-CN' : 'en-US', {
    timeZone: timezone,
    weekday: 'short',
  }).format(instant);
  if (!chinese) return `<current_time>${stamp} ${weekday}</current_time>`;
  const parts = new Intl.DateTimeFormat('zh-CN-u-ca-chinese', {
    timeZone: timezone,
    month: 'long',
    day: 'numeric',
  }).formatToParts(instant);
  const month = parts.find((part) => part.type === 'month')?.value ?? '';
  const day = Number(parts.find((part) => part.type === 'day')?.value ?? 0);
  const lunar = month && day >= 1 && day <= 30 ? `农历${month}${chineseDay(day)}` : undefined;
  return `<current_time>${stamp} ${weekday}${lunar ? ' ' + lunar : ''}</current_time>`;
}

export async function renderDeviceEnvironment(
  path?: string,
  mainConversationId?: string,
  now = Date.now(),
) {
  const env = await deviceEnvironment(path);
  const interfaceLanguage = displayLanguage(env);
  const systemLanguage = languageTag(env?.systemLanguage);
  const timezone = resolvedTimezone(env?.timeZone);
  const appField =
    interfaceLanguage &&
    'app display language: ' + (interfaceLanguage === 'en' ? 'English' : 'Simplified Chinese');
  const systemField = systemLanguage && 'System language: ' + systemLanguage;
  const fields = [
    appField,
    systemField,
    `Time zone: ${timezone} (${utcOffset(timezone, new Date(now))})`,
    (env?.operatingSystem === 'macOS' || env?.operatingSystem === 'Windows') &&
      'Operating system: ' + env.operatingSystem,
    mainConversationId && 'Owning main conversation ID: ' + mainConversationId,
  ].filter(Boolean);
  return { fields: fields.join(' · '), languageField: appField || systemField };
}
