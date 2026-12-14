import { act, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { ModelPicker } from '../src/renderer/pages/models/model-picker';
import { modelKey } from '../src/renderer/pages/models/model-catalog';
import { ChatView } from '../src/renderer/pages/chat/chat';
import { client } from '../src/renderer/host/chat-client';

const models = ['carbon', 'neon']
  .flatMap((id) =>
    ['low', 'high'].map((effort) => ({
      id,
      name: `${id} ${effort}`,
      groupKey: id,
      groupLabel: id,
      source: 'native',
      reasoningEffort: effort,
      levelKey: effort,
      levelLabel: effort,
      defaultReasoningEffort: 'high',
    })),
  )
  .concat([{ id: 'single', name: 'single', source: 'native' }]);
let update,
  calls = [];
function Fixture() {
  const [selected, setSelected] = useState(modelKey(models[0]));
  update = setSelected;
  return (
    <>
      <button id="outside">outside</button>
      <ModelPicker
        models={models}
        kind="codex"
        selected={selected}
        label="Model"
        placeholder="none"
        unlisted={undefined}
        disabled={false}
        onSelect={(key) => calls.push(key)}
        onSettings={() => {}}
      />
    </>
  );
}
const root = createRoot(document.getElementById('root'));
const check = (value, message) => {
  if (!value) throw Error(message);
};
const click = async (selector) =>
  act(async () => {
    const e = document.querySelector(selector);
    check(e, selector);
    e.click();
  });
const open = async () =>
  act(async () => {
    const e = document.querySelector('.model-picker-trigger');
    e.focus();
    e.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, key: 'Enter' }));
    e.click();
  });
await act(async () => root.render(<Fixture />));
await open();
check(!document.querySelector('.model-picker-adjust'), 'no redundant sliders button on rows');
check(
  !document.querySelector('[data-group-id="carbon"] .model-picker-choice small'),
  'no redundant effort badge on multi-variant rows',
);
const nativeRaf = window.requestAnimationFrame;
window.requestAnimationFrame = (callback) => setTimeout(() => callback(performance.now()), 0);
try {
  await act(async () => {
    const carbonChoice = document.querySelector('[data-group-id="carbon"] .model-picker-choice');
    carbonChoice.focus();
    carbonChoice.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, key: 'ArrowRight' }));
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
} finally {
  window.requestAnimationFrame = nativeRaf;
}
check(
  document.activeElement?.classList.contains('model-picker-level'),
  'ArrowRight focuses reasoning levels',
);
await act(async () => {
  document.activeElement.dispatchEvent(
    new KeyboardEvent('keydown', { bubbles: true, key: 'ArrowLeft' }),
  );
});
check(
  document.activeElement ===
    document.querySelector('[data-group-id="carbon"] .model-picker-choice'),
  'ArrowLeft returns focus to active model choice',
);
await click('[data-group-id="neon"] .model-picker-choice');
check(calls.length === 0 && document.querySelector('.model-picker-panel'), 'draft remains open');
check(
  document.querySelector('.model-picker-level[aria-pressed="true"]')?.textContent.includes('high'),
  'neon default',
);
await click('[data-group-id="carbon"] .model-picker-choice');
check(
  document.querySelector('.model-picker-level[aria-pressed="true"]')?.textContent.includes('low'),
  'committed effort restored',
);
await click('.model-picker-level:last-child');
check(calls.length === 1 && calls[0] === modelKey(models[1]), 'effort commits once');
calls = [];
await open();
await act(async () => update(modelKey(models[2])));
await click('.model-picker-trigger');
check(calls.length === 0, 'external update must not revert');
await open();
await click('[data-group-id="carbon"] .model-picker-choice');
await act(async () =>
  document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })),
);
check(calls.length === 0, 'escape discards draft');
await open();
await click('[data-group-id="carbon"] .model-picker-choice');
await act(async () => {
  const outside = document.querySelector('#outside');
  outside.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, pointerType: 'mouse' }));
  outside.focus();
  outside.click();
});
check(
  !document.querySelector('.model-picker-panel') &&
    calls.length === 1 &&
    calls[0] === modelKey(models[1]),
  'outside click commits selected group once',
);
calls = [];
await open();
await click('[data-group-id="carbon"] .model-picker-choice');
await click('.model-picker-footer button');
check(calls.length === 0, 'settings discards draft');
await open();
await act(async () =>
  [...document.querySelectorAll('.model-picker-choice')]
    .find((e) => e.textContent.includes('single'))
    .click(),
);
check(calls.length === 1 && calls[0] === modelKey(models[4]), 'single commits');
const disabledModels = [
  { id: 'unavailable', name: 'unavailable', source: 'native', available: false },
  { id: 'available', name: 'available', source: 'native' },
];
const focusPicker = (options) => (
  <ModelPicker
    models={options}
    kind="codex"
    selected={modelKey(options[0])}
    label="Model"
    placeholder="none"
    unlisted={undefined}
    disabled={false}
    onSelect={() => {}}
    onSettings={() => {}}
  />
);
await act(async () => root.render(focusPicker(disabledModels)));
await open();
check(
  document.activeElement?.textContent.includes('available') && !document.activeElement.disabled,
  'focus uses enabled row',
);
await act(async () => root.render(null));
await act(async () =>
  root.render(focusPicker(disabledModels.map((m) => ({ ...m, available: false })))),
);
await open();
check(
  document.querySelector('.model-picker-panel')?.contains(document.activeElement),
  'all disabled keeps focus in popover',
);
await act(async () => root.render(null));
client.profiles = async () => [{ profileId: 'codex', kind: 'codex', availability: 'ready' }];
client.models = async () => [
  { id: 'first', name: 'First', source: 'native' },
  { id: 'second', name: 'Second', source: 'native' },
];
client.watch = () => ({ close() {}, refresh() {} });
let rejectSwitch;
client.selectRuntime = () =>
  new Promise((resolve, reject) => {
    rejectSwitch = reject;
  });
const chat = {
  conversationId: 'fixture',
  profileId: 'codex',
  kind: 'codex',
  purpose: 'main',
  model: { id: 'first' },
  messages: [],
  events: [],
  runs: [],
  status: 'running',
  runId: 'run',
  canSend: true,
};
await act(async () =>
  root.render(
    <ChatView
      desktopMain
      agentName="Fixture"
      initialChat={chat}
      harnessRevision={0}
      modelSettingsRevision={0}
      onOpenSettings={() => {}}
    />,
  ),
);
await act(async () => new Promise((resolve) => setTimeout(resolve, 20)));
await open();
await act(async () =>
  [...document.querySelectorAll('.model-picker-choice')]
    .find((e) => e.textContent.includes('Second'))
    .click(),
);
check(
  document.querySelector('.model-picker-trigger').textContent.includes('Second'),
  'optimistic trigger',
);
await act(async () => rejectSwitch(Error('fixture failure')));
check(
  document.querySelector('.model-picker-trigger').textContent.includes('First'),
  'failed switch reverts trigger',
);
document.documentElement.dataset.verification = 'passed';
