import { z } from 'zod';
import { browserPageUrlLimit } from '@hi-harness/contracts/browser-activity';
import { execFile } from 'node:child_process';
import { basename } from 'node:path';
import { promisify } from 'node:util';

const exec = promisify(execFile);
export const browserIdentity = z.object({
  name: z.string().max(160),
  pid: z.number().int().positive().optional(),
  bundleId: z.string().max(256).optional(),
});
export type BrowserIdentity = z.infer<typeof browserIdentity>;
export const pageAddress = z
  .string()
  .url()
  .max(browserPageUrlLimit)
  .refine((value) => {
    const url = new URL(value);
    if (url.protocol === 'file:')
      return !url.host && !url.pathname.startsWith('//') && !url.pathname.endsWith('/');
    return ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password;
  });
export const webAddress = pageAddress.refine((value) => new URL(value).protocol !== 'file:');
export const activeTab = z.object({
  title: z.string().max(1000),
  url: pageAddress,
  at: z.string().datetime(),
  tabId: z.number().int().nonnegative().optional(),
  windowId: z.number().int().nonnegative().optional(),
  windowFocused: z.boolean().optional(),
  documentId: z.string().max(128).optional(),
});
export const pageSnapshot = z.object({
  at: z.string().datetime(),
  viewportText: z.string().max(5000),
  scrollY: z.number().finite(),
  width: z.number().int().nonnegative(),
  height: z.number().int().nonnegative(),
  markdown: z.string().max(95000),
  truncated: z.boolean(),
});
export const stateReply = z.object({
  tab: activeTab,
  viewport: pageSnapshot.omit({ markdown: true }).optional(),
  snapshot: pageSnapshot.optional(),
  selection: z.string().max(12000).optional(),
});
export function operationRoute(
  browser: BrowserIdentity,
  runtimeKind?: string,
): Record<string, string> {
  if (
    browser.bundleId === 'com.citrolabs.ego.lite' ||
    (process.platform !== 'darwin' && browser.name === 'Ego Lite')
  )
    return {
      method: 'ego-browser',
      skill: 'ego-browser',
      ifUnavailable:
        runtimeKind === 'codex'
          ? 'use Codex Browser Use or Computer Use if available for the same target, or ask the user to enable it'
          : 'ask the user to enable the ego-browser skill',
    };
  if (runtimeKind === 'codex')
    return {
      method: 'codex',
      preferred: 'Browser Use for the identified tab',
      fallback: 'Computer Use for the identified application',
      ifUnavailable: 'ask the user to enable Browser Use or Computer Use in Codex',
    };
  return { method: 'content_only' };
}

// Native Messaging starts the helper. Identify its browser ancestor, never the currently frontmost app or the webpage's user agent.
export async function launchingBrowser(): Promise<BrowserIdentity> {
  const unknown = { name: 'Unknown browser' };
  try {
    if (process.platform === 'win32') {
      const command = `$n=${process.ppid}; for($i=0;$i -lt 6 -and $n -gt 1;$i++){$p=Get-CimInstance Win32_Process -Filter ("ProcessId="+$n);if(!$p){break};[Console]::WriteLine(([string]$p.ProcessId)+" "+$p.Name);$n=$p.ParentProcessId}`;
      const { stdout } = await exec(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-Command', command],
        { windowsHide: true, timeout: 2500 },
      );
      for (const row of stdout.trim().split(/\r?\n/)) {
        const m = /^(\d+) (.+)$/.exec(row);
        if (m) {
          const name = browserExecutable(m[2]!);
          if (name) return { name, pid: Number(m[1]) };
        }
      }
      return unknown;
    }
    let pid = process.ppid;
    for (let depth = 0; depth < 6 && pid > 1; depth++) {
      const { stdout } = await exec('/bin/ps', ['-p', String(pid), '-o', 'ppid=,comm='], {
        timeout: 1000,
      });
      const match = /^\s*(\d+)\s+(.+)$/.exec(stdout.trim());
      if (!match) break;
      const path = match[2]!;
      if (process.platform === 'darwin') {
        const app = /^(.+?\.app)\/Contents\//.exec(path)?.[1];
        if (app) {
          const plist = app + '/Contents/Info.plist';
          const schemes = await exec(
            '/usr/bin/plutil',
            ['-extract', 'CFBundleURLTypes', 'json', '-o', '-', plist],
            { timeout: 1000 },
          );
          const types = z
            .array(z.object({ CFBundleURLSchemes: z.array(z.string()).optional() }))
            .parse(JSON.parse(schemes.stdout));
          if (!types.some((type) => type.CFBundleURLSchemes?.includes('https'))) return unknown;
          const id = await exec(
            '/usr/bin/plutil',
            ['-extract', 'CFBundleIdentifier', 'raw', '-o', '-', plist],
            { timeout: 1000 },
          );
          return { name: basename(app, '.app'), pid, bundleId: id.stdout.trim() };
        }
      } else {
        const name = browserExecutable(basename(path));
        if (name) return { name, pid };
      }
      pid = Number(match[1]);
    }
  } catch {
    /* Some browsers and operating systems hide their parent process. Content sync still works. */
  }
  return unknown;
}
function browserExecutable(file: string) {
  return (
    {
      chrome: 'Google Chrome',
      'google-chrome': 'Google Chrome',
      chromium: 'Chromium',
      firefox: 'Firefox',
      msedge: 'Microsoft Edge',
      'microsoft-edge': 'Microsoft Edge',
      'ego-lite': 'Ego Lite',
      'ego lite': 'Ego Lite',
    } as Record<string, string>
  )[file.toLowerCase().replace(/\.exe$/, '')];
}
