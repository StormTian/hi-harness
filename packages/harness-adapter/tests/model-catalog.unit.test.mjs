import assert from 'node:assert/strict';
import test from 'node:test';
import { customCatalog, customModels, nativeModelRef } from '@hi-harness/harness-adapter';

const model = {
  id: 'research',
  provider: 'hh-team',
  protocol: 'responses',
  baseUrl: 'https://models.example.invalid/v1',
  apiKey: 'fixture-key',
};

test('the public catalog omits credentials and defaults to the model ID for display', () => {
  const [entry] = customCatalog(customModels([model]));
  assert.deepEqual(entry, {
    id: 'research',
    provider: 'hh-team',
    name: 'research',
    source: 'custom',
  });
  assert.equal(nativeModelRef(entry), 'hh-team/research');
});

test('custom providers cannot collide with each other or claim a native provider', () => {
  assert.throws(() => customModels([model, { ...model, id: 'another' }]), /Duplicate/);
  assert.throws(() => customModels([{ ...model, provider: 'openai' }]));
});

test('provider endpoints must keep embedded credentials out of the URL', () => {
  for (const baseUrl of [
    'https://user:pass@example.invalid/v1',
    'https://example.invalid/v1?token=secret',
  ])
    assert.throws(() => customModels([{ ...model, baseUrl }]));
});

test('custom models preserve validated reasoning and compat fields while omitting them from public catalog', () => {
  const reasoningModel = {
    ...model,
    protocol: 'chat-completions',
    reasoning: true,
    compat: {
      supportsReasoningEffort: true,
      thinkingFormat: 'deepseek',
    },
  };
  const [parsed] = customModels([reasoningModel]);
  assert.equal(parsed.reasoning, true);
  assert.deepEqual(parsed.compat, {
    supportsReasoningEffort: true,
    thinkingFormat: 'deepseek',
  });
  const [entry] = customCatalog([parsed]);
  assert.deepEqual(entry, {
    id: 'research',
    provider: 'hh-team',
    name: 'research',
    source: 'custom',
  });
});

test('custom model compat rejects unknown keys and unsupported thinking formats', () => {
  assert.throws(() =>
    customModels([
      {
        ...model,
        protocol: 'chat-completions',
        reasoning: true,
        compat: { thinkingFormat: 'invalid-format' },
      },
    ]),
  );
  assert.throws(() =>
    customModels([
      {
        ...model,
        protocol: 'chat-completions',
        reasoning: true,
        compat: { unknownFlag: true },
      },
    ]),
  );
});

test('custom model cross-field validation rejects contradictory reasoning and protocol combinations', () => {
  assert.throws(
    () =>
      customModels([
        {
          ...model,
          protocol: 'chat-completions',
          reasoning: false,
          compat: { supportsReasoningEffort: true, thinkingFormat: 'deepseek' },
        },
      ]),
    /reasoning: true/,
  );
  assert.throws(
    () =>
      customModels([
        {
          ...model,
          protocol: 'chat-completions',
          compat: { supportsReasoningEffort: true },
        },
      ]),
    /reasoning: true/,
  );
  assert.throws(
    () =>
      customModels([
        {
          ...model,
          protocol: 'responses',
          reasoning: true,
          compat: { thinkingFormat: 'qwen-chat-template' },
        },
      ]),
    /chat-completions/,
  );

  const [validResponses] = customModels([
    {
      ...model,
      protocol: 'responses',
      reasoning: true,
      compat: { supportsReasoningEffort: true },
    },
  ]);
  assert.equal(validResponses.reasoning, true);
  assert.deepEqual(validResponses.compat, { supportsReasoningEffort: true });
});
