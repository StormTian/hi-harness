// Development-only: production select and shell styles, no account, network or model calls.
import React, { useState } from 'react';
import { createRoot } from 'react-dom/client';
import { hhColors } from '@hi-harness/design-tokens';
import { UiSelect } from '../src/renderer/ui/ui-select';
import { ChatMessages } from '../src/renderer/pages/chat/chat-messages';
import { SessionColumn } from '../src/renderer/app/session-column';
import { initializeLanguage } from '../src/renderer/i18n/locale';
import { ArtifactMenu } from '../src/renderer/pages/chat/cards/artifact-menu';
import '../src/renderer/app/styles.css';
import '../src/renderer/pages/settings/settings-navigation.css';
import '../src/renderer/pages/chat/cards/artifacts.css';

const h = React.createElement;
const language = new URLSearchParams(location.search).get('language');
if (language === 'en' || language === 'zh-CN') {
  localStorage.setItem('hh.desktop.language', language);
  initializeLanguage();
}
for (const [name, value] of Object.entries(hhColors))
  document.documentElement.style.setProperty('--' + name, value);
const options = Array.from({ length: 30 }, (_, i) => ({
  value: String(i),
  label: `GPT-${i + 1} · Model with a long name`,
  detail: '执行器原生 / Runtime native',
}));
const showNavigation = new URLSearchParams(location.search).has('navigation');
const turns = Array.from({ length: 24 }, (_, i) => ({
  id: 'turn-' + i,
  text: 'Question ' + (i + 1),
}));
let selection;
function Picker({ appearance }) {
  const [value, setValue] = useState('0');
  return h(UiSelect, {
    label: appearance,
    appearance,
    value,
    options,
    onChange(next) {
      selection = next;
      setValue(next);
    },
  });
}
function Preview({ appearance = 'compact' }) {
  const [open, setOpen] = useState(true);
  return h(
    'div',
    { className: 'desktop-app' },
    h('aside', { className: 'rail' }, 'hi harness'),
    h(
      SessionColumn,
      {
        open,
        hidden: false,
        onInteractingChange() {},
      },
      h('button', { className: 'chats-toggle', onClick: () => setOpen(!open) }, '会话'),
      h(
        'div',
        { className: 'chat-drawer-clip' },
        h(
          'aside',
          { className: 'chat-drawer is-visible', style: { paddingTop: 80 } },
          '主聊 / 旁聊',
        ),
      ),
    ),
    h(
      'main',
      { className: 'app-main' },
      showNavigation &&
        h(
          'div',
          { className: 'chat-view' },
          h(
            ChatMessages,
            {
              ref: null,
              composerActions: null,
              conversationId: 'fixture',
              panelOpen: false,
              turns,
              lastMessageText: 'last',
              hasEarlier: false,
              onReachTop() {},
            },
            turns.map((turn) =>
              h(
                'div',
                {
                  key: turn.id,
                  'data-chat-turn': turn.id,
                  'data-chat-message': turn.id,
                  style: { minHeight: 120, padding: 16 },
                },
                turn.text,
              ),
            ),
          ),
        ),
      h(
        'div',
        { id: 'anchor', style: { position: 'absolute', left: 8, bottom: 24, width: 120 } },
        h(Picker, { appearance }),
      ),
      h(
        'div',
        { id: 'artifact', style: { position: 'absolute', left: 8, top: 100, width: 120 } },
        h(ArtifactMenu, {
          artifact: { kind: 'file', title: 'Fixture', path: '/tmp/fixture.md' },
          onPreview() {},
          onError() {},
          children: 'Fixture file',
        }),
      ),
    ),
    h(
      'dialog',
      { className: 'settings-dialog', id: 'settings', onCancel: (event) => event.preventDefault() },
      h('div', { style: { padding: 24 } }, h(Picker, { appearance: 'field' })),
    ),
  );
}
const root = createRoot(document.querySelector('#root'));
root.render(h(Preview));
const wait = () => new Promise((resolve) => setTimeout(resolve, 300));
const assert = (condition, message) => {
  if (!condition) throw Error(message);
};
function inspect(selector = '[role="listbox"]') {
  const menu = document.querySelector(selector);
  assert(menu, 'menu did not open');
  const r = menu.getBoundingClientRect();
  assert(r.width > 0 && r.height > 0, 'empty menu');
  assert(
    r.left >= 0 && r.top >= 0 && r.right <= innerWidth && r.bottom <= innerHeight,
    'menu outside viewport',
  );
  // Radix temporarily disables outside pointer events. Restore hit testing just for the
  // probe so an opaque sidebar cannot pass this check merely by ignoring the pointer.
  const previous = document.body.style.pointerEvents;
  document.body.style.pointerEvents = 'auto';
  const obscured = [];
  for (const x of [r.left + 8, r.left + r.width / 2, r.right - 8]) {
    for (const y of [r.top + 8, r.top + r.height / 2, r.bottom - 8]) {
      if (!menu.contains(document.elementFromPoint(x, y))) obscured.push([x, y]);
    }
  }
  document.body.style.pointerEvents = previous;
  assert(!obscured.length, `menu obscured at ${JSON.stringify(obscured)}`);
  return { x: r.x, y: r.y, width: r.width, height: r.height };
}
async function open(trigger) {
  trigger.focus();
  trigger.dispatchEvent(
    new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }),
  );
  await wait();
}
window.overlayTest = {
  inspect,
  selection: () => selection,
  mount(appearance = 'compact') {
    root.render(h(Preview, { key: appearance, appearance }));
  },
  async show() {
    await open(document.querySelector('#anchor [role="combobox"]'));
  },
};
