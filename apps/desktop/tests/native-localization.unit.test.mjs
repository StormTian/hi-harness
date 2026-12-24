import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const native = fileURLToPath(new URL('../native/', import.meta.url));
const han = /\p{Script=Han}/u;
// Match both literal arguments and mask only the Chinese one. An English argument
// or another hard-coded string on the same line is still checked.
const localized = /(DesktopLanguage\.text\(\s*")((?:\\.|[^"\\])*)("\s*,\s*"(?:\\.|[^"\\])*"\s*\))/g;

test('all native desktop Swift sources use bilingual text for Chinese interface strings', () => {
  const misses = [];
  for (const file of readdirSync(native, { recursive: true }).filter((path) =>
    path.endsWith('.swift'),
  )) {
    const source = readFileSync(resolve(native, file), 'utf8');
    const visible = source.replace(
      localized,
      (_, start, chinese, end) => start + chinese.replace(/[^\r\n]/g, ' ') + end,
    );
    for (const [index, line] of visible.split('\n').entries()) {
      if (!line.trimStart().startsWith('//') && han.test(line))
        misses.push(file + ':' + (index + 1) + ' ' + line.trim());
    }
  }
  assert.deepEqual(misses, []);
});

test('the pet status menu and accessible button use the same named action', () => {
  const language = readFileSync(resolve(native, 'DesktopLanguage.swift'), 'utf8');
  const menu = readFileSync(resolve(native, 'DesktopCompanion.swift'), 'utf8');
  const view = readFileSync(resolve(native, 'CompanionView.swift'), 'utf8');
  assert.match(language, /openPetMessages.*"打开伙伴消息面板", "Open pet messages"/);
  assert.match(language, /openMainChat.*"打开主会话", "Open Main Chat"/);
  assert.match(menu, /withTitle: bellActionTitle, action: #selector\(togglePanel\)/);
  assert.match(
    menu,
    /bellOpensMainChat \? DesktopLanguage\.openMainChat : DesktopLanguage\.openPetMessages/,
  );
  assert.match(view, /accessibilityLabel\(model\.bellActionTitle\)/);
  assert.doesNotMatch(menu, /companion panel/i);
});

test('the OpenClaw icon exposes the same brand name as the Runtime entry in WebKit', () => {
  const icon = readFileSync(new URL('../public/source-openclaw.svg', import.meta.url), 'utf8');
  assert.match(icon, /aria-labelledby="title">\s*<title id="title">OpenClaw<\/title>/);
  assert.doesNotMatch(icon, /<desc[\s>]/);
});
