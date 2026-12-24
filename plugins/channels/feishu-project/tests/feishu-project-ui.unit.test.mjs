import assert from 'node:assert/strict';
import test from 'node:test';
import { parseHTML } from 'linkedom';

const { document } = parseHTML('<!doctype html><html><body></body></html>');
globalThis.document = document;

const { mount } = await import('../ui/index.js');

const intervalLabel = 'Poll interval (seconds, 30–3600)';
const projectKeyLabel = 'Space Project Key';

/** Let every pending promise of the panel settle. */
const settle = async () => {
  for (let i = 0; i < 10; i++) await new Promise((resolve) => setTimeout(resolve, 0));
};

/** Mount the watch panel against a scripted `/manage` endpoint. */
function mountWatchPanel(respond) {
  const host = document.createElement('div');
  const requests = [];
  mount(host, {
    locale: 'en',
    contributionId: 'feishu-project-watch',
    signal: new AbortController().signal,
    client: {
      request: async (_method, _path, body) => {
        requests.push(body);
        return respond(body);
      },
    },
  });
  const root = host.shadowRoot;
  const field = (label) => {
    const node = [...root.querySelectorAll('label')].find((n) => n.textContent === label);
    const input = node?.parentElement.querySelector('input');
    if (!input) throw new Error(`missing field: ${label}`);
    return input;
  };
  const actions = root.querySelectorAll('.actions button');
  return {
    requests,
    saves: () => requests.filter((body) => body.action === 'save_watch'),
    interval: () => field(intervalLabel),
    projectKey: () => field(projectKeyLabel),
    add: () => actions[0],
    save: () => actions[1],
    remove: (projectKey) => {
      const item = [...root.querySelectorAll('.space-item')].find((li) =>
        li.textContent.includes(projectKey),
      );
      if (!item) throw new Error(`missing space: ${projectKey}`);
      return item.querySelector('button');
    },
    shown: () =>
      [...root.querySelectorAll('.space-item')].map(
        (li) => li.firstElementChild.firstElementChild.textContent,
      ),
    controls: () => [...root.querySelectorAll('input,button'), ...host.querySelectorAll('input')],
  };
}

const stored = (watchedSpaces) => ({
  watchedSpaces,
  syncEnabled: true,
  syncIntervalSeconds: 120,
});

test('a rejected removal keeps the space in the next interval-only save', async () => {
  const panel = mountWatchPanel((body) => {
    if (body.action === 'get_config') return stored([{ projectKey: 'A' }]);
    throw new Error('invalid_input');
  });
  await settle();
  assert.deepEqual(panel.shown(), ['A']);

  panel.remove('A').onclick();
  await settle();
  assert.deepEqual(panel.shown(), ['A'], 'a rejected removal must not change the shown list');

  panel.interval().value = '60';
  panel.save().onclick();
  await settle();

  const saves = panel.saves();
  assert.equal(saves.length, 2);
  assert.deepEqual(saves[1].watchedSpaces, [{ projectKey: 'A' }]);
  assert.equal(saves[1].syncIntervalSeconds, 60);
});

test('a save that failed after the write adopts the stored list', async () => {
  let state = stored([{ projectKey: 'A' }]);
  const panel = mountWatchPanel((body) => {
    if (body.action === 'get_config') return structuredClone(state);
    state = { ...state, watchedSpaces: body.watchedSpaces };
    throw new Error('worker restart failed');
  });
  await settle();

  panel.remove('A').onclick();
  await settle();
  assert.deepEqual(panel.shown(), [], 'the reloaded list reflects what the server stored');

  panel.save().onclick();
  await settle();
  assert.deepEqual(panel.saves()[1].watchedSpaces, []);
});

test('a rejected add keeps the typed space out of the next save', async () => {
  const panel = mountWatchPanel((body) => {
    if (body.action === 'get_config') return stored([{ projectKey: 'A' }]);
    throw new Error('invalid_input');
  });
  await settle();

  panel.projectKey().value = 'B';
  panel.add().onclick();
  await settle();
  assert.deepEqual(panel.shown(), ['A']);
  assert.equal(panel.projectKey().value, 'B', 'a rejected add keeps the input for a retry');

  panel.save().onclick();
  await settle();
  assert.deepEqual(panel.saves()[1].watchedSpaces, [{ projectKey: 'A' }]);
});

test('a failed reload after a failed save pauses saving', async () => {
  let loads = 0;
  const panel = mountWatchPanel((body) => {
    if (body.action === 'get_config') {
      if (++loads > 1) throw new Error('unavailable');
      return stored([{ projectKey: 'A' }]);
    }
    throw new Error('invalid_input');
  });
  await settle();

  panel.remove('A').onclick();
  await settle();
  assert.ok(panel.controls().every((control) => control.disabled));

  const before = panel.requests.length;
  panel.projectKey().value = 'B';
  panel.add().onclick();
  panel.save().onclick();
  await settle();
  assert.equal(panel.requests.length, before, 'no save may start from an unread list');
});

test('an unread initial load pauses saving instead of overwriting the stored spaces', async () => {
  const panel = mountWatchPanel(() => {
    throw new Error('unavailable');
  });
  await settle();
  assert.ok(panel.controls().every((control) => control.disabled));

  panel.save().onclick();
  await settle();
  assert.equal(panel.saves().length, 0);
});

test('a confirmed save adopts the list the server returned', async () => {
  const panel = mountWatchPanel((body) => {
    if (body.action === 'get_config') return stored([{ projectKey: 'A' }]);
    return {
      ...stored(body.watchedSpaces.map((space) => ({ ...space, onlyMine: false }))),
      syncIntervalSeconds: body.syncIntervalSeconds,
    };
  });
  await settle();

  panel.projectKey().value = 'B';
  panel.add().onclick();
  await settle();
  assert.deepEqual(panel.shown(), ['A', 'B']);
  assert.equal(panel.projectKey().value, '', 'a confirmed add clears the input');

  panel.remove('A').onclick();
  await settle();
  assert.deepEqual(panel.shown(), ['B']);
  assert.deepEqual(panel.saves()[1].watchedSpaces, [{ projectKey: 'B', onlyMine: false }]);
});

test('a fractional interval is rounded to the integer the schema accepts', async () => {
  const panel = mountWatchPanel((body) => {
    if (body.action === 'get_config') return stored([]);
    return stored(body.watchedSpaces);
  });
  await settle();

  panel.interval().value = '30.5';
  panel.save().onclick();
  await settle();

  assert.equal(panel.saves()[0].syncIntervalSeconds, 31);
});
