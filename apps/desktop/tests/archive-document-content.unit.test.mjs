import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { archiveDocumentContent } from '../dist/renderer/pages/archive/archive-document-content.js';

const template = readFileSync(
  new URL('../../../packages/prompts/templates/memory/user.v1.md', import.meta.url),
  'utf8',
);

test('reading and editing a fresh runtime template starts with an empty profile', () => {
  const content = archiveDocumentContent('user', template, template);
  assert.equal(content.readable, '');
  assert.equal(content.summary, undefined);
  assert.equal(content.manual, '');
});

test('profile display keeps filled sections and prioritizes active preferences', () => {
  const profile = template.replace('- 母语：', '- 母语：中文');
  const managed =
    '<!-- hh-memory:start -->\n- 先给结论 [偏好 Wiki](<wiki/preference.md>)\n<!-- hh-memory:end -->';
  const actual = archiveDocumentContent('user', profile + '\n' + managed + '\n', template);
  assert.equal(actual.summary, '先给结论');
  assert.equal(actual.readable, '- 先给结论\n\n## 已发生的事实\n\n- 母语：中文');
  assert.equal(actual.manual, '## 已发生的事实\n\n- 母语：中文');
  assert.equal(actual.managed, managed);
});

test('editing keeps custom headings, notes, and empty fields outside the seed', () => {
  const custom = '# 自定义画像\n\n> 这里是我自己的说明。\n\n- 母语：\n\n## 待补充';
  assert.equal(archiveDocumentContent('user', custom, template).manual, custom);
  const combined = template + '\n## 自定义分组\n\n- 待确认：';
  assert.equal(
    archiveDocumentContent('user', combined, template).manual,
    '## 自定义分组\n\n- 待确认：',
  );
});

test('the profile preview shows learned text without Markdown or wiki paths', () => {
  const block =
    '<!-- hh-memory:start -->\n## Preferences\n\n- **Reports**：Lead with results（[详情](<../wiki/id.md>)）\n<!-- hh-memory:end -->';
  const profile = archiveDocumentContent('user', template + block, template);
  assert.equal(profile.summary, 'Reports：Lead with results');
  assert.equal(profile.manual, '');
  assert.equal(profile.managed, block);
});
