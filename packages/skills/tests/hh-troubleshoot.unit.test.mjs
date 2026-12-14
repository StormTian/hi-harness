import assert from 'node:assert/strict';
import { access, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';
import { listSkills, readSkillFile } from '../dist/index.js';

const repoRoot = fileURLToPath(new URL('../../..', import.meta.url));

test('hh-troubleshoot built-in skill exposes all referenced docs and helper scripts', async (t) => {
  const workspace = await mkdtemp(join(tmpdir(), 'hh-troubleshoot-skill-'));
  t.after(() => rm(workspace, { recursive: true, force: true }));

  const skills = await listSkills(workspace);
  const troubleshoot = skills.find((item) => item.name === 'hh-troubleshoot');
  assert.ok(troubleshoot, 'hh-troubleshoot must be registered as a built-in skill');
  assert.equal(troubleshoot.source, 'builtin');

  const skillMd = await readSkillFile(workspace, 'hh-troubleshoot', 'SKILL.md', {
    source: 'builtin',
  });
  assert.match(skillMd, /runtime_environment_info/);
  assert.match(skillMd, /https:\/\/github\.com\/hi-harness\/hi-harness/);
  assert.match(skillMd, /hi\.harness\.official@gmail\.com/);

  for (const relativePath of [
    'references/knowledge-map.md',
    'references/templates.md',
    'references/privacy-audit.md',
    'scripts/troubleshoot_helper.py',
  ]) {
    const content = await readSkillFile(workspace, 'hh-troubleshoot', relativePath, {
      source: 'builtin',
    });
    assert.ok(content.length > 0, `${relativePath} must be non-empty`);
  }
});

test('hh-troubleshoot templates and helper stay aligned with repository templates and SECURITY.md', async (t) => {
  const workspace = await mkdtemp(join(tmpdir(), 'hh-troubleshoot-sync-'));
  t.after(() => rm(workspace, { recursive: true, force: true }));

  const [bugRaw, featureRaw, configRaw, securityMd, templatesMd, helperPy, knowledgeMapMd] =
    await Promise.all([
      readFile(join(repoRoot, '.github/ISSUE_TEMPLATE/bug_report.yml'), 'utf8'),
      readFile(join(repoRoot, '.github/ISSUE_TEMPLATE/feature_request.yml'), 'utf8'),
      readFile(join(repoRoot, '.github/ISSUE_TEMPLATE/config.yml'), 'utf8'),
      readFile(join(repoRoot, 'SECURITY.md'), 'utf8'),
      readSkillFile(workspace, 'hh-troubleshoot', 'references/templates.md', { source: 'builtin' }),
      readSkillFile(workspace, 'hh-troubleshoot', 'scripts/troubleshoot_helper.py', {
        source: 'builtin',
      }),
      readSkillFile(workspace, 'hh-troubleshoot', 'references/knowledge-map.md', {
        source: 'builtin',
      }),
    ]);

  const bugTemplate = parse(bugRaw);
  const featureTemplate = parse(featureRaw);
  const config = parse(configRaw);

  for (const template of [bugTemplate, featureTemplate]) {
    for (const field of template.body) {
      if (!field.id) continue;
      assert.ok(
        templatesMd.includes(`\`${field.id}\``),
        `references/templates.md is missing field id ${field.id}`,
      );
      if (field.attributes?.label) {
        assert.ok(
          templatesMd.includes(field.attributes.label),
          `references/templates.md is missing field label ${field.attributes.label}`,
        );
      }
      if (field.id === 'area' && Array.isArray(field.attributes?.options)) {
        for (const option of field.attributes.options) {
          assert.ok(
            templatesMd.includes(option),
            `references/templates.md is missing Area option: ${option}`,
          );
          assert.ok(
            helperPy.includes(option),
            `scripts/troubleshoot_helper.py is missing Area option: ${option}`,
          );
        }
      }
    }
  }

  const qaLink = config.contact_links.find((item) => item.name === 'Ask a question')?.url;
  assert.ok(qaLink);
  assert.ok(
    templatesMd.includes(qaLink),
    'references/templates.md must include Discussions Q&A URL',
  );
  assert.ok(helperPy.includes(qaLink), 'troubleshoot_helper.py must include Discussions Q&A URL');

  assert.match(securityMd, /hi\.harness\.official@gmail\.com/);
  assert.match(securityMd, /\[Security\]/);
  assert.ok(templatesMd.includes('hi.harness.official@gmail.com'));
  assert.ok(templatesMd.includes('[Security]'));
  assert.ok(helperPy.includes('hi.harness.official@gmail.com'));

  // Every markdown file referenced in knowledge-map.md must exist in the repository.
  const docPaths = [
    ...knowledgeMapMd.matchAll(
      /`(README(?:\.zh-CN)?\.md|CONTRIBUTING\.md|SECURITY\.md|docs\/[a-z0-9/_-]+\.md)`/g,
    ),
  ].map((match) => match[1]);
  assert.ok(docPaths.length >= 10, 'expected documented repo paths in knowledge-map.md');
  for (const docPath of docPaths) {
    await access(join(repoRoot, docPath));
  }
});
