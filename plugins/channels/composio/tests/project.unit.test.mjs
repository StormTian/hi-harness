import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { channelPlugin, toolResult } from '../dist/index.js';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { writePrivateTextFile, readOptionalTextFile } from '@hi-harness/fs';
import { projectAccess, readProject, projectRequest } from '../dist/project.js';

test(
  'a first connection reports the component download and can cancel it before authorization',
  {
    skip: !(
      (process.platform === 'win32' && process.arch === 'x64') ||
      (['darwin', 'linux'].includes(process.platform) && ['arm64', 'x64'].includes(process.arch))
    ),
  },
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'hh-project-preparation-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const deployment = await channelPlugin.configure({}, { dataDirectory: root });
    const context = { principalId: 'u', scope: { tenantId: 't', accountId: 'a', agentId: 'pa' } };
    const connection = deployment.bind(context, 'example', 'connection');
    const attempt = new AbortController();
    const stages = [];
    await assert.rejects(
      connection.prepareConnection(attempt.signal, (progress) => {
        stages.push(progress);
        attempt.abort();
      }),
      { name: 'AbortError' },
    );
    assert.deepEqual(stages, [{ phase: 'downloading' }]);
  },
);

test('selection stays within the login organization and two connections cannot replace an existing project', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'hh-project-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const projects = [
    { id: 'one', org_id: 'org', name: 'One' },
    { id: 'two', org_id: 'org', name: 'Two' },
  ];
  let rejected = false;
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const path = new URL(url).pathname;
    assert.equal(options.method ?? 'GET', 'GET');
    assert.equal(options.headers['x-org-id'], 'org');
    if (path === '/api/v3.1/org/project/list') return Response.json({ data: projects });
    if (path === '/api/v3.1/auth/session/info')
      return Response.json({
        project: { nano_id: options.headers['x-project-id'], org: { id: 'org' } },
      });
    assert.equal(path, '/api/v3.1/toolkits');
    if (rejected) return new Response(null, { status: 401 });
    return Response.json({ items: [] });
  });
  const context = { principalId: 'u', scope: { tenantId: 't', accountId: 'a', agentId: 'pa' } };
  const owner = createHash('sha256')
    .update(JSON.stringify(['t', 'a', 'u']))
    .digest('hex');
  const directory = join(root, 'channels', 'composio', owner);
  const access = projectAccess(root, directory, 'connection');
  const loginFile = join(directory, 'login', 'connection', 'user_data.json');
  await writePrivateTextFile(
    loginFile,
    JSON.stringify({ api_key: 'test-user-key', org_id: 'org' }),
  );
  assert.deepEqual(await access.projects(), projects);
  const deployed = await channelPlugin.configure({}, { dataDirectory: root });
  const flow = deployed.bind(context, 'example', 'connection').authorization;
  assert.deepEqual(
    (await flow.choices(context)).choices.map((p) => p.label),
    ['One', 'Two'],
  );
  projects[1].name = 'One';
  assert.deepEqual(
    (await flow.choices(context)).choices.map((p) => p.label),
    ['One · one', 'One · two'],
  );
  const results = await Promise.allSettled(projects.map((p) => access.select(p)));
  assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1);
  assert.equal(results.find((r) => r.status === 'rejected').reason.code, 'invalid_input');
  assert.equal(
    (await readProject(directory)).id,
    results[0].status === 'fulfilled' ? 'one' : 'two',
  );
  assert.equal(await readOptionalTextFile(loginFile), null);
  rejected = true;
  const binding = await readProject(directory);
  await assert.rejects(
    projectRequest(directory, { ...binding, userKey: 'old' }, '/api/v3.1/toolkits'),
    {
      code: 'unauthorized',
    },
  );
  assert.deepEqual(await readProject(directory), binding);
  await assert.rejects(projectRequest(directory, binding, '/api/v3.1/toolkits'), {
    code: 'unauthorized',
  });
  assert.equal(await readProject(directory), undefined);
});

test('developer setup and enabled project configs are distinguished before opening a hosted link', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'hh-auth-options-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const scope = { tenantId: 't', accountId: 'a', agentId: 'pa' };
  const context = { principalId: 'u', scope };
  const owner = createHash('sha256')
    .update(JSON.stringify(['t', 'a', 'u']))
    .digest('hex');
  await writePrivateTextFile(
    join(root, 'channels', 'composio', owner, 'project.json'),
    JSON.stringify({ id: 'p', org: 'o', userKey: 'sample' }),
  );
  let required = ['client_secret'];
  let items = [];
  t.mock.method(globalThis, 'fetch', async (url) => {
    const path = new URL(url).pathname;
    if (path === '/api/v3.1/auth_configs') return Response.json({ items });
    assert.equal(path, '/api/v3.1/toolkits/example');
    return Response.json({
      composio_managed_auth_schemes: [],
      auth_config_details: [{ mode: 'API_KEY', fields: { auth_config_creation: { required } } }],
    });
  });
  const deployed = await channelPlugin.configure({}, { dataDirectory: root });
  const connection = deployed.bind(context, 'example', 'example-connection');
  await connection.prepareConnection(new AbortController().signal, assert.fail);
  const flow = connection.authorization;
  const setupChoice = await flow.choices(context);
  assert.equal(setupChoice.choices[0].id, 'setup');
  assert.equal(setupChoice.choices[0].labels.en, 'Open Composio Auth Configs');
  assert.match(setupChoice.label, /授权方式/);
  assert.match(setupChoice.labels.en, /authorization method/);
  await flow.select(context, 'setup');
  const setup = await flow.begin(context, new AbortController().signal);
  assert.equal(setup.authorizationUrl, 'https://dashboard.composio.dev/~/project/auth-configs');
  required = [];
  assert.equal(await flow.choices(context), undefined);
  const config = {
    id: 'ac_disabled',
    name: 'Disabled',
    auth_scheme: 'API_KEY',
    status: 'DISABLED',
    is_enabled_for_tool_router: true,
    toolkit: { slug: 'example' },
  };
  items = [config];
  assert.equal((await flow.choices(context)).choices[0].id, 'setup');
  items.push(
    ...['ac_first', 'ac_second'].map((id) => ({
      ...config,
      id,
      status: 'ENABLED',
      name: '团队 / ' + id,
    })),
  );
  assert.deepEqual(
    (await flow.choices(context)).choices.map((c) => c.id),
    ['ac_first', 'ac_second'],
  );
  const methods = await flow.choices(context);
  assert.equal(methods.labels.en, 'Choose an authorization method');
  assert.equal(methods.choices[0].label, '团队 / ac_first');
});

test('a resolved tool failure is reported to the model as an error', () => {
  for (const [resultType, code] of [
    ['failed', 'unavailable'],
    ['blocked', 'insufficient_scope'],
  ]) {
    assert.throws(
      () => toolResult({ resultType, data: {}, error: 'upstream detail', logId: 'log' }),
      { code },
    );
  }
});
