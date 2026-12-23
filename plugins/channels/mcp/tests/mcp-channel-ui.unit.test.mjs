import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { mount } from '../ui/index.js';

/** The panel touches a small part of the DOM, so the fixture implements only that. */
class FakeNode {
  constructor(tagName) {
    this.tagName = tagName.toUpperCase();
    this.children = [];
    this.listeners = new Map();
    this.className = '';
    this.textContent = '';
    this.value = '';
    this.checked = false;
    this.disabled = false;
    this.hidden = false;
  }

  append(...nodes) {
    this.children.push(...nodes);
  }

  replaceChildren(...nodes) {
    this.children = [...nodes];
  }

  setAttribute(name, value) {
    this[name] = value;
  }

  attachShadow() {
    return new FakeNode('shadow-root');
  }

  addEventListener(type, handler) {
    const handlers = this.listeners.get(type) ?? [];
    handlers.push(handler);
    this.listeners.set(type, handlers);
  }

  dispatch(type) {
    for (const handler of this.listeners.get(type) ?? []) handler({ type });
    const inline = this[`on${type}`];
    if (typeof inline === 'function') inline({ type });
  }

  querySelectorAll(selector) {
    const tags = selector.split(',').map((tag) => tag.trim().toUpperCase());
    const found = [];
    const walk = (node) => {
      for (const child of node.children) {
        if (tags.includes(child.tagName)) found.push(child);
        walk(child);
      }
    };
    walk(this);
    return found;
  }
}

function createDocument() {
  const created = [];
  return {
    created,
    createElement(tagName) {
      const node = new FakeNode(tagName);
      created.push(node);
      return node;
    },
  };
}

function fieldInput(document, label) {
  for (const field of document.created.filter((node) => node.className === 'field')) {
    const [labelNode, input] = field.children;
    if (labelNode?.tagName === 'LABEL' && labelNode.textContent === label) return input;
  }
  throw new Error(`No field labelled "${label}"`);
}

function button(document, text) {
  const found = document.created.find(
    (node) => node.tagName === 'BUTTON' && node.textContent === text,
  );
  if (!found) throw new Error(`No button labelled "${text}"`);
  return found;
}

function writeCheckbox(document) {
  const found = document.created.find(
    (node) => node.tagName === 'INPUT' && node.type === 'checkbox',
  );
  if (!found) throw new Error('No write access checkbox');
  return found;
}

const URL_LABEL = 'Server URL';
const HEADERS_LABEL = 'Secret headers (Key=Value per line; KEY= deletes a saved one)';
const AUTH_LABEL = 'Authentication';
const SAVE_LABEL = 'Save & connect';

const SAVED = {
  configured: true,
  transport: { type: 'streamable-http', url: 'https://mcp.example.com/mcp' },
  auth: { mode: 'headers', secretHeaderNames: ['X-Token', 'X-Org'] },
  allowWriteTools: false,
  secrets: {
    hasBearerToken: false,
    secretHeaderNames: ['X-Org', 'X-Token'],
    secretEnvKeys: [],
    hasOAuthClientSecret: false,
  },
  connected: false,
};

/** Lets the panel finish the request it starts while mounting. */
async function settle() {
  for (let index = 0; index < 4; index += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
}

async function openPanel(saved = SAVED) {
  const document = createDocument();
  const previousDocument = globalThis.document;
  globalThis.document = document;
  const calls = [];
  const context = {
    locale: 'en',
    connectionId: 'conn-ui',
    signal: { aborted: false },
    client: {
      async request(_method, _path, body) {
        calls.push(body);
        if (body.action === 'get_config') return structuredClone(saved);
        if (body.action === 'save_config') {
          return {
            configured: true,
            ...body.config,
            secrets: {
              hasBearerToken: false,
              secretHeaderNames: Object.keys(body.secrets?.secretHeaders ?? {}).sort(),
              secretEnvKeys: [],
              hasOAuthClientSecret: false,
            },
            connected: false,
          };
        }
        return { connected: false, tools: [] };
      },
    },
    mountSwitch: () => ({ update() {}, unmount() {} }),
  };
  const instance = mount(new FakeNode('div'), context);
  await settle();
  return {
    document,
    calls,
    async save() {
      await button(document, SAVE_LABEL).onclick();
      const body = calls.at(-1);
      assert.equal(body.action, 'save_config');
      return body;
    },
    close() {
      instance.unmount();
      globalThis.document = previousDocument;
    },
  };
}

describe('@hi-harness/channel-mcp settings panel', () => {
  it('keeps the saved header names when an endpoint edit is reverted', async () => {
    const panel = await openPanel();
    try {
      const url = fieldInput(panel.document, URL_LABEL);
      url.value = 'https://other.example.com/mcp';
      url.dispatch('input');
      url.value = SAVED.transport.url;
      url.dispatch('input');

      const body = await panel.save();
      assert.deepEqual(body.config.transport, SAVED.transport);
      assert.deepEqual([...body.config.auth.secretHeaderNames].sort(), ['X-Org', 'X-Token']);
      // Nothing was re-entered, so the host must keep the stored values.
      assert.equal(body.secrets, undefined);
    } finally {
      panel.close();
    }
  });

  it('keeps the saved header names when an authentication change is reverted', async () => {
    const panel = await openPanel();
    try {
      const auth = fieldInput(panel.document, AUTH_LABEL);
      auth.value = 'bearer';
      auth.dispatch('change');
      auth.value = 'headers';
      auth.dispatch('change');

      const body = await panel.save();
      assert.deepEqual([...body.config.auth.secretHeaderNames].sort(), ['X-Org', 'X-Token']);
      assert.equal(body.secrets, undefined);
    } finally {
      panel.close();
    }
  });

  it('drops the saved header names when the endpoint really changes', async () => {
    const panel = await openPanel();
    try {
      const url = fieldInput(panel.document, URL_LABEL);
      url.value = 'https://other.example.com/mcp';
      url.dispatch('input');
      fieldInput(panel.document, HEADERS_LABEL).value = 'X-Token=token-2';

      const body = await panel.save();
      assert.deepEqual(body.config.transport, {
        type: 'streamable-http',
        url: 'https://other.example.com/mcp',
      });
      assert.deepEqual(body.config.auth.secretHeaderNames, ['X-Token']);
      assert.deepEqual(body.secrets.secretHeaders, { 'X-Token': 'token-2' });
    } finally {
      panel.close();
    }
  });

  it('still deletes a saved header after a reverted endpoint edit', async () => {
    const panel = await openPanel();
    try {
      const url = fieldInput(panel.document, URL_LABEL);
      url.value = 'https://other.example.com/mcp';
      url.dispatch('input');
      url.value = SAVED.transport.url;
      url.dispatch('input');
      fieldInput(panel.document, HEADERS_LABEL).value = 'X-Org=';

      const body = await panel.save();
      assert.deepEqual(body.config.auth.secretHeaderNames, ['X-Token']);
      assert.deepEqual(body.secrets.secretHeaders, { 'X-Org': '' });
    } finally {
      panel.close();
    }
  });

  it('leaves stored names behind when the saved connection does not use header authentication', async () => {
    // The manage API accepts a header patch for any authentication mode, so a
    // stored bundle can hold header names the saved connection never sends.
    const panel = await openPanel({
      ...SAVED,
      auth: { mode: 'bearer' },
      secrets: { ...SAVED.secrets, hasBearerToken: true, secretHeaderNames: ['X-Legacy'] },
    });
    try {
      const auth = fieldInput(panel.document, AUTH_LABEL);
      auth.value = 'headers';
      auth.dispatch('change');

      const body = await panel.save();
      assert.deepEqual(body.config.auth.secretHeaderNames, []);
      assert.equal(body.secrets, undefined);
    } finally {
      panel.close();
    }
  });

  it('keeps the saved write access when an endpoint edit is reverted', async () => {
    const panel = await openPanel({ ...SAVED, allowWriteTools: true });
    try {
      const url = fieldInput(panel.document, URL_LABEL);
      url.value = 'https://other.example.com/mcp';
      url.dispatch('input');
      url.value = SAVED.transport.url;
      url.dispatch('input');

      // The switch already shows what Save will submit.
      assert.equal(writeCheckbox(panel.document).checked, true);
      const body = await panel.save();
      assert.equal(body.config.allowWriteTools, true);
      // The switch shows what the host kept.
      assert.equal(writeCheckbox(panel.document).checked, true);
    } finally {
      panel.close();
    }
  });

  it('keeps an explicit write access change after a reverted endpoint edit', async () => {
    const panel = await openPanel({ ...SAVED, allowWriteTools: true });
    try {
      const url = fieldInput(panel.document, URL_LABEL);
      url.value = 'https://other.example.com/mcp';
      url.dispatch('input');
      url.value = SAVED.transport.url;
      url.dispatch('input');
      const toggle = writeCheckbox(panel.document);
      toggle.checked = false;
      toggle.dispatch('change');

      assert.equal(toggle.checked, false);
      const body = await panel.save();
      assert.equal(body.config.allowWriteTools, false);
    } finally {
      panel.close();
    }
  });

  it('shows an explicit choice made during a real change once the edit is reverted', async () => {
    const panel = await openPanel({ ...SAVED, allowWriteTools: false });
    try {
      const url = fieldInput(panel.document, URL_LABEL);
      url.value = 'https://other.example.com/mcp';
      url.dispatch('input');
      const toggle = writeCheckbox(panel.document);
      toggle.checked = true;
      toggle.dispatch('change');
      url.value = SAVED.transport.url;
      url.dispatch('input');

      assert.equal(toggle.checked, true);
      const body = await panel.save();
      assert.equal(body.config.allowWriteTools, true);
    } finally {
      panel.close();
    }
  });

  it('clears the write access when the endpoint really changes', async () => {
    const panel = await openPanel({ ...SAVED, allowWriteTools: true });
    try {
      const url = fieldInput(panel.document, URL_LABEL);
      url.value = 'https://other.example.com/mcp';
      url.dispatch('input');

      assert.equal(writeCheckbox(panel.document).checked, false);
      const body = await panel.save();
      assert.equal(body.config.allowWriteTools, false);
    } finally {
      panel.close();
    }
  });

  it('keeps the saved write access when an authentication change is reverted', async () => {
    const panel = await openPanel({ ...SAVED, allowWriteTools: true });
    try {
      const auth = fieldInput(panel.document, AUTH_LABEL);
      auth.value = 'bearer';
      auth.dispatch('change');
      auth.value = 'headers';
      auth.dispatch('change');

      assert.equal(writeCheckbox(panel.document).checked, true);
      const body = await panel.save();
      assert.equal(body.config.allowWriteTools, true);
    } finally {
      panel.close();
    }
  });

  it('clears the write access when the authentication mode really changes', async () => {
    const panel = await openPanel({ ...SAVED, allowWriteTools: true });
    try {
      const auth = fieldInput(panel.document, AUTH_LABEL);
      auth.value = 'bearer';
      auth.dispatch('change');

      assert.equal(writeCheckbox(panel.document).checked, false);
      const body = await panel.save();
      assert.equal(body.config.auth.mode, 'bearer');
      assert.equal(body.config.allowWriteTools, false);
    } finally {
      panel.close();
    }
  });
});
