import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { readConfig, startRuntimeService } from '../../apps/runtime-service/dist/index.js';
import { createChatClient, createGatewayClient } from '../../packages/client-sdk/dist/index.js';
import { createDebugExecution, debugContext } from '../../packages/conversations/dist/debug.js';
import { createIdeaGuidance } from '../../packages/goals/dist/index.js';
import { createPromptService } from '../../packages/prompts/dist/index.js';
import { openSqliteStorage } from '../../plugins/storage/sqlite/dist/index.js';
import { testDirectory } from '../support/test-directory.mjs';

test('Ideas use the requesting desktop language through draft rendering and Main Chat submission', async (t) => {
  const root = await testDirectory('hh-idea-locale-');
  await mkdir(join(root, '.runtime'));
  await writeFile(
    join(root, '.runtime/desktop-environment.json'),
    JSON.stringify({ interfaceLanguage: 'zh-CN' }),
  );
  const token = randomUUID();
  const config = readConfig(
    {},
    {
      version: 1,
      logLevel: 'silent',
      storage: { dataRoot: root },
      gateway: { port: 0 },
      accounts: [{ tenantId: 'test', accountId: 'owner', token }],
    },
    { cwd: root },
  );
  const service = await startRuntimeService(config, {
    context: debugContext,
    createExecution: ({ storage }) => createDebugExecution(storage, 0),
  });
  t.after(() => service.stop());
  const gateway = createGatewayClient({ baseUrl: service.url, token });
  const client = createChatClient({
    request: (path, method, body) => gateway.request(method, path, body),
  });
  const { ideas } = await client.pluginUi('desktop');
  const presets = ideas.filter(
    (idea) => idea.pluginId === 'hh-ideas' && idea.placements.includes('ideas'),
  );
  assert.deepEqual(presets.map((idea) => idea.id).sort(), [
    'clean-backlog',
    'connect-apps',
    'daily-plan',
    'deadlines',
    'github-pr-review',
    'industry-watch',
    'intro-work',
    'meetings',
    'messages',
    'projects',
    'sync-memory',
    'weekly-report',
  ]);
  const connectApps = presets.find((idea) => idea.id === 'connect-apps');
  assert.deepEqual(connectApps?.action, { kind: 'navigate', target: 'connections' });
  assert.equal(connectApps?.group, 'getting-started');
  const chatPresets = presets.filter((idea) => !idea.action);
  for (const idea of presets) {
    assert.ok(['getting-started', 'projects', 'daily'].includes(idea.group), idea.id);
    assert.ok(idea.copy.title.trim() && idea.copy.description.trim(), idea.id);
    assert.ok(
      idea.translations?.en?.title?.trim() && idea.translations?.en?.description?.trim(),
      idea.id,
    );
    assert.doesNotMatch(idea.translations.en.title, /\p{Script=Han}/u, idea.id);
    assert.doesNotMatch(idea.translations.en.description, /\p{Script=Han}/u, idea.id);
  }
  const manual = ideas.find((idea) => idea.pluginId === 'hh-ideas' && idea.form === 'goal');
  const fields = { title: '发布 {{description}}', description: 'Track the $& rollout.' };
  const prompts = createPromptService();
  const main = await gateway.main();
  for (const locale of ['en', 'zh-CN']) {
    for (const idea of chatPresets) {
      const selection =
        idea.id === 'github-pr-review'
          ? { repository: 'https://github.com/example/another-repo', timezone: 'America/New_York' }
          : {};
      const preview = await client.previewIdea(idea, randomUUID(), selection, locale);
      const { draft } = await client.startIdea(idea, randomUUID(), selection, locale);
      assert.equal(preview.draft, draft);
      if (idea.id === 'github-pr-review') {
        assert.ok(draft.includes(selection.repository));
        assert.ok(draft.includes('America/New_York'));
        assert.doesNotMatch(draft, /保存前确认使用的时区|confirm the time zone before saving/);
        const fallback = await client.startIdea(
          idea,
          randomUUID(),
          { repository: selection.repository },
          locale,
        );
        assert.match(
          fallback.draft,
          locale === 'en' ? /could not be determined/ : /无法获取本地时区/,
        );
        await assert.rejects(
          client.startIdea(
            idea,
            randomUUID(),
            { repository: selection.repository, timezone: 'Bad/Zone' },
            locale,
          ),
        );
        assert.ok(!draft.includes('https://github.com/hi-harness/hi-harness'));
        await assert.rejects(
          client.startIdea(idea, randomUUID(), { repository: 'https://evil.example/repo' }, locale),
        );
      }
      assert.ok(draft.length > 0);
      assert.equal(/\p{Script=Han}/u.test(draft), locale === 'zh-CN', idea.id);
      if (idea.id === 'meetings') {
        await gateway.send(main.conversationId, draft, randomUUID());
        // The debug run echoes its instruction, which ends with the per-turn <current_time> tag.
        await t.waitFor(
          async () =>
            assert.ok(
              (await gateway.snapshot()).messages.some(
                (message) =>
                  message.role === 'assistant' &&
                  message.text
                    .replace(/\n\n<current_time>[^<]*<\/current_time>$/, '')
                    .endsWith(draft),
              ),
            ),
          { timeout: 10_000 },
        );
      }
    }
    const { draft } = await client.startIdea(manual, randomUUID(), fields, locale);
    assert.ok(draft.includes(fields.title + '\n' + fields.description));
    assert.ok(draft.startsWith(locale === 'en' ? 'I’d like to create' : '我想创建'));
    // The approvals preset is available to distributions independently of the public card list.
    const approvals = await prompts.render({
      id: locale === 'en' ? 'ideas.approvals.en' : 'ideas.approvals',
      version: '1.0.0',
      variables: {},
    });
    assert.match(approvals.text, locale === 'en' ? /ask my permission/ : /征求我同意/);
  }
  assert.ok((await client.startIdea(manual, randomUUID(), fields)).draft.startsWith('我想创建'));
  await writeFile(
    join(root, '.runtime/desktop-environment.json'),
    JSON.stringify({ interfaceLanguage: 'en' }),
  );
  assert.ok(
    (await client.startIdea(manual, randomUUID(), fields)).draft.startsWith('I’d like to create'),
  );
});

test('a source-backed idea keeps its original language and materials through confirmation and retries', async (t) => {
  const storage = await openSqliteStorage(
    join(await testDirectory('hh-idea-followup-'), 'state.sqlite'),
  );
  t.after(() => storage.close());
  const request = {
    principalId: 'owner',
    scope: { tenantId: 'test', accountId: 'owner', agentId: 'pa' },
  };
  const schedules = [],
    goals = [],
    messages = [];
  const guidance = createIdeaGuidance({
    storage,
    goalTasks: {
      async createGoal(_request, input) {
        goals.push(input);
        return { ...input, goalId: 'goal' };
      },
    },
    scheduler: () => ({
      async create(_request, input) {
        schedules.push(input);
      },
    }),
    conversations: () => ({
      main: async () => ({ conversationId: 'main' }),
      get: async () => ({ conversationId: 'main', purpose: 'main' }),
      goal: async () => ({ conversationId: 'goal-chat' }),
      snapshot: async () => ({ messages: [] }),
      async send(_request, input) {
        messages.push(input);
      },
    }),
  });
  const service = guidance.bindings('test-plugin', 'source');
  for (const locale of ['en', 'zh-CN']) {
    const item = {
      sourceKey: [locale],
      source: '文档',
      title: '发布 v2',
      message: 'From the source',
      constraints: { descriptionSuffix: '', rules: [], scheduleSuffix: '原始附注' },
    };
    const {
      items: [draft],
    } = await service.start(request, randomUUID(), [item], locale);
    const {
      items: [retried],
    } = await service.start(request, randomUUID(), [item], locale === 'en' ? 'zh-CN' : 'en');
    assert.equal(retried.locale, locale);
    const source = { ref: '文档', finding: 'On track', retrieval: 'Read the report' };
    const ready = await service.prepare(
      request,
      {
        draftId: draft.draftId,
        expectedRevision: draft.revision,
        summary: 'Current progress',
        description: '目标范围',
        rules: ['Use the original sources'],
        evidenceRefs: [source.ref],
        tracking: { method: 'Check weekly', blockers: [], sources: [source] },
        schedule: {
          label: 'Weekly review',
          rule: { kind: 'cron', expression: '0 9 * * 1' },
          timezone: 'UTC',
        },
      },
      { conversationId: 'main', runId: 'prepare' },
    );
    await service.confirm(request, draft.draftId, ready.revision);
    const english = locale === 'en';
    assert.equal(goals.at(-1).title, english ? 'Follow up on “发布 v2”' : '跟进「发布 v2」');
    assert.ok(goals.at(-1).rules.includes((english ? 'Reference: ' : '参考资料：') + source.ref));
    assert.ok(
      goals
        .at(-1)
        .rules.some((rule) => rule.startsWith((english ? 'Source: ' : '跟进来源：') + source.ref)),
    );
    assert.match(schedules.at(-1).instruction, english ? /^Check the sources/ : /^按目标/);
    assert.ok(schedules.at(-1).instruction.endsWith(item.constraints.scheduleSuffix));
    assert.match(messages.at(-1).text, english ? /^Follow-up confirmed/ : /^已确认跟进/);
    assert.ok(messages.at(-1).text.endsWith(ready.plan.summary));
  }
});
