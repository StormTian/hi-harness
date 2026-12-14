import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { testDirectory } from '../../../tests/support/test-directory.mjs';
import { runtimeEnvironmentTool } from '../dist/bootstrap/conversations/runtime-environment.js';

const repoRoot = fileURLToPath(new URL('../../..', import.meta.url));
const context = {
  scope: { tenantId: 't1', accountId: 'a1', agentId: 'ag1' },
  principalId: 'u1',
  requestId: 'req1',
  traceId: 'trace1',
};

test('runtime_environment_info returns packaged build metadata, active harness/model, and boolean network flags without leaking secrets', async () => {
  const dir = await testDirectory('runtime-env-packaged-');
  const deviceEnvFile = join(dir, 'desktop-environment.json');
  await writeFile(deviceEnvFile, JSON.stringify({ operatingSystem: 'macOS' }));

  const tool = runtimeEnvironmentTool({
    build: {
      version: '1.2.3',
      branch: 'main',
      revision: 'abcdef123456',
      dirty: false,
      builtAt: '2026-12-09T00:00:00.000Z',
      secretLeakField: 'should-never-appear',
    },
    deviceEnvironmentFile: deviceEnvFile,
    defaultModelProvider: 'openai',
    decisionEnabled: true,
    decisionProvider: 'openai',
    conversations: () => ({
      async get() {
        return {
          runtimeProfileId: 'codex-default',
          runtimeModel: {
            id: 'gpt-5',
            provider: 'openai',
            reasoningEffort: 'medium',
          },
        };
      },
    }),
    env: {
      HTTPS_PROXY: 'http://alice:top-secret-pass@proxy.corp.internal:8080',
      NO_PROXY: 'corp.internal',
    },
  });

  const defs = await tool.list(context, 'run-1');
  assert.deepEqual(
    defs.map((d) => d.name),
    ['runtime_environment_info'],
  );

  const response = await tool.invoke(context, {
    name: 'runtime_environment_info',
    callId: 'call-1',
    input: {},
    runId: 'run-1',
    origin: {
      conversationId: 'conv-1',
      runId: 'run-1',
      runtimeKind: 'codex',
    },
  });

  assert.equal(response.isError, false);
  const output = response.output;
  assert.equal(output.repository, 'https://github.com/hi-harness/hi-harness');
  assert.deepEqual(output.app, {
    sourceMode: 'packaged',
    version: '1.2.3',
    branch: 'main',
    revision: 'abcdef123456',
    dirty: false,
    builtAt: '2026-12-09T00:00:00.000Z',
  });
  assert.equal(output.runtime.deploymentMode, 'local_desktop');
  assert.equal(output.runtime.deviceOs, 'macOS');
  assert.deepEqual(output.harness, { kind: 'codex', profileId: 'codex-default' });
  assert.deepEqual(output.model, {
    decisionEnabled: true,
    decisionProvider: 'openai',
    defaultProvider: 'openai',
    selectedModel: 'gpt-5',
    provider: 'openai',
    reasoningEffort: 'medium',
  });
  assert.deepEqual(output.network, {
    proxyConfigured: true,
    noProxyConfigured: true,
    remoteRuntime: false,
  });

  const serialized = JSON.stringify(output);
  assert.doesNotMatch(serialized, /top-secret-pass/);
  assert.doesNotMatch(serialized, /proxy\.corp\.internal/);
  assert.doesNotMatch(serialized, /should-never-appear/);
});

test('runtime_environment_info falls back to source checkout metadata and rejects unexpected arguments', async () => {
  const tool = runtimeEnvironmentTool({
    publicUrl: 'https://runtime.example.com',
    decisionEnabled: false,
    conversations: () => undefined,
    sourceRoot: repoRoot,
    env: {},
  });

  const bad = await tool.invoke(context, {
    name: 'runtime_environment_info',
    callId: 'call-bad',
    input: { extra: true },
    runId: 'run-2',
  });
  assert.equal(bad.isError, true);
  assert.deepEqual(bad.output, { error: 'invalid_input' });

  const ok = await tool.invoke(context, {
    name: 'runtime_environment_info',
    callId: 'call-ok',
    input: {},
    runId: 'run-2',
  });
  assert.equal(ok.isError, false);
  assert.equal(ok.output.app.sourceMode, 'source');
  assert.ok(ok.output.app.version);
  assert.ok(ok.output.app.revision);
  assert.equal(ok.output.runtime.deploymentMode, 'remote_public');
  assert.deepEqual(ok.output.network, {
    proxyConfigured: false,
    noProxyConfigured: false,
    remoteRuntime: true,
  });
  // Must never echo the publicUrl itself.
  assert.doesNotMatch(JSON.stringify(ok.output), /runtime\.example\.com/);
});

test('runtime_environment_info reports unknown sourceMode when release file exists without git metadata', async () => {
  const dir = await testDirectory('runtime-env-nogit-');
  const { mkdir } = await import('node:fs/promises');
  await mkdir(join(dir, 'distributions/public/config'), { recursive: true });
  await writeFile(
    join(dir, 'distributions/public/config/desktop-release.json'),
    JSON.stringify({ version: '2.0.0' }),
  );
  const tool = runtimeEnvironmentTool({
    decisionEnabled: false,
    conversations: () => undefined,
    sourceRoot: dir,
    env: {},
  });
  const ok = await tool.invoke(context, {
    name: 'runtime_environment_info',
    callId: 'call-nogit',
    input: {},
    runId: 'run-3',
  });
  assert.equal(ok.isError, false);
  assert.equal(ok.output.app.sourceMode, 'unknown');
  assert.equal(ok.output.app.version, '2.0.0');
});
