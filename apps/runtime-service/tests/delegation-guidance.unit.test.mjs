import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createPromptService } from '@hi-harness/prompts';
import { readSkillFile } from '@hi-harness/skills';
import { promptManifest } from '../../../packages/prompts/dist/manifest.js';
import { testDirectory } from '../../../tests/support/test-directory.mjs';
import { currentRuntimeName } from '../dist/bootstrap/current-runtime.js';

const prompts = createPromptService();

async function renderRuntimeGuidance(kind) {
  return (
    await prompts.render({
      id: 'runtime.delegation-guidance',
      version: '1.0.0',
      variables: { runtime: currentRuntimeName(kind) },
    })
  ).text;
}

test('runtime delegation guidance reports only the current runtime and uses benefit-vs-overhead rules', async () => {
  assert.deepEqual(
    promptManifest
      .filter((entry) => entry.id === 'runtime.delegation-support')
      .map((entry) => entry.version),
    [],
    'legacy runtime.delegation-support template is removed',
  );
  assert.deepEqual(
    promptManifest
      .filter((entry) => entry.id === 'runtime.delegation-guidance')
      .map((entry) => entry.version),
    ['1.0.0'],
  );

  for (const [kind, expectedLabel] of [
    ['codex', 'Codex'],
    ['claude-code', 'Claude Code'],
    ['opencode', 'OpenCode'],
    ['openclaw', 'OpenClaw'],
    ['pi', 'Pi'],
    ['antigravity', 'Antigravity'],
    ['gemini', 'Gemini CLI'],
    ['dsh', 'DeepSeek Harness'],
    ['custom-harness', 'custom-harness'],
    ['  custom-trimmed  ', 'custom-trimmed'],
    ['', 'unknown'],
    [undefined, 'unknown'],
  ]) {
    const text = (await renderRuntimeGuidance(kind)).trim();
    assert.equal(
      text,
      `Current runtime: ${expectedLabel}. When a tool to delegate work to an independent agent is available this turn and permissions allow it, prefer delegating long-running or self-contained work to an independent agent—especially when this conversation is handling multiple events or tasks concurrently. This is a judgment call, not a rigid rule: handle short or simple tasks directly when idle or when delegation and coordination overhead outweighs the benefit. Follow the applicable delegation guide. Tool acceptance does not establish that a result was delivered; verify the returned result before reporting completion.`,
    );
    assert.doesNotMatch(
      text,
      /Codex persists|OpenCode reports|does not guarantee|asynchronous|wake the conversation|parent turn|grants no additional authorization|proactively/i,
    );
  }
});

test('system and main-rules templates keep a single active version aligned with the delegation guidance', async () => {
  assert.deepEqual(
    promptManifest
      .filter((entry) => entry.id === 'conversation.system')
      .map((entry) => entry.version),
    ['1.29.0'],
  );
  assert.deepEqual(
    promptManifest
      .filter((entry) => entry.id === 'conversation.main-rules')
      .map((entry) => entry.version),
    ['1.24.0'],
  );

  const systemText = (
    await prompts.render({
      id: 'conversation.system',
      version: '1.29.0',
      variables: {},
    })
  ).text;
  assert.match(
    systemText,
    /prefer delegating long-running or self-contained work—such as multi-round investigation, troubleshooting, or batch processing—to an independent agent, especially when this conversation is handling multiple events or tasks concurrently/,
  );
  assert.match(
    systemText,
    /This is a judgment call, not a rigid rule: handle short or simple tasks directly when idle or when delegation and coordination overhead outweighs the benefit\./,
  );
  assert.doesNotMatch(
    systemText,
    /asynchronous return of completion|host explicitly supports|End the current turn after dispatch|more proactively/i,
  );

  const mainRulesText = (
    await prompts.render({
      id: 'conversation.main-rules',
      version: '1.24.0',
      variables: {},
    })
  ).text;
  assert.match(
    mainRulesText,
    /prefer delegating long-running or self-contained investigations and batch work according to the hh-goal delegation guide—especially when Main is handling multiple events or tasks concurrently—while handling short or simple tasks directly when idle or when delegation and coordination overhead outweighs the benefit\./,
  );
  assert.doesNotMatch(
    mainRulesText,
    /Dispatch long investigations asynchronously|sitting idle after dispatch|more proactively/i,
  );
});

test('the scheduled task reminder has one active version aligned with the delegation guidance', async () => {
  const versions = promptManifest
    .filter((entry) => entry.id === 'conversation.task-due')
    .map((entry) => entry.version);
  assert.deepEqual(versions, ['1.9.0']);

  const text = (
    await prompts.render({
      id: 'conversation.task-due',
      version: '1.9.0',
      variables: {
        tasks: '- [task-1] Investigate the regression (Agent)',
        handoff: 'When the user needs a reminder, deliver it here.',
      },
    })
  ).text;
  assert.match(
    text,
    /When a tool to delegate work to an independent agent is available this turn and permissions allow it, prefer delegating independent, long-running work—especially when this conversation is handling multiple events or tasks concurrently; handle short tasks directly when idle or when delegation overhead outweighs the benefit\. Verify the returned deliverable before treating the task as done\./,
  );
  assert.doesNotMatch(
    text,
    /supports an asynchronous result|host explicitly guarantees|parent turn|proactively/i,
  );
});

test('hh-goal delegation skill files remove host wake-up assumptions and relative degree words', async () => {
  const workspace = await testDirectory('hh-goal-delegation-');
  const files = [
    'SKILL.md',
    'playbooks/delegate.md',
    'playbooks/work-context.md',
    'playbooks/advance.md',
    'playbooks/messages.md',
  ];
  const contents = new Map();
  for (const relativePath of files) {
    const content = await readSkillFile(workspace, 'hh-goal', relativePath, { source: 'builtin' });
    contents.set(relativePath, content);
    assert.doesNotMatch(
      content,
      /宿主保证异步回投|宿主明确保证|宿主不保证异步回投|没有回投保证|异步委派|派发后释放会话|更积极|更加/,
      relativePath,
    );
  }
  assert.match(contents.get('SKILL.md'), /优先委派给独立 subagent/);
  assert.match(contents.get('SKILL.md'), /这不是绝对规则/);
  assert.match(contents.get('playbooks/delegate.md'), /权衡收益与通信协调成本/);
  assert.match(contents.get('playbooks/delegate.md'), /当前会话正同时处理多个事件或任务时/);
  assert.match(contents.get('playbooks/delegate.md'), /按所用工具的返回机制回收并核实结果后再交付/);
});
