import assert from 'node:assert/strict';
import { testFileSymlink } from '../../../tests/support/file-symlink.mjs';
import test from 'node:test';
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  deleteSkill,
  enabledSkills,
  installSkill,
  listSkills,
  setSkillEnabled,
  skillSummaries,
  placeSkills,
  readSkillFile,
  readSkillDocument,
  remapSkillPreferences,
} from '../dist/index.js';

const skill = async (root, name, description = 'd', extra = {}) => {
  await mkdir(join(root, 'skills', name), { recursive: true });
  await writeFile(
    join(root, 'skills', name, 'SKILL.md'),
    `---\nname: ${name}\ndescription: ${description}\n---\n\n# ${name}\n`,
  );
  for (const [file, text] of Object.entries(extra)) {
    await mkdir(join(root, 'skills', name, file, '..'), { recursive: true });
    await writeFile(join(root, 'skills', name, file), text);
  }
};

test('builtin and workspace skills merge; builtin takes priority; invalid entries are skipped', async (t) => {
  const workspace = await mkdtemp(join(tmpdir(), 'hh-skills-'));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  assert.deepEqual(
    (await listSkills(workspace)).map((s) => [s.name, s.source]),
    [
      ['hh-goal', 'builtin'],
      ['hh-troubleshoot', 'builtin'],
    ],
  );
  const builtin = (await listSkills(workspace)).find((s) => s.name === 'hh-goal');
  const troubleshoot = (await listSkills(workspace)).find((s) => s.name === 'hh-troubleshoot');
  await skill(workspace, 'hh-goal', 'mine');
  await skill(workspace, 'notes', 'take notes');
  await mkdir(join(workspace, 'skills', 'broken'), { recursive: true });
  await writeFile(join(workspace, 'skills', 'broken', 'SKILL.md'), 'no frontmatter');
  const skills = await listSkills(workspace);
  assert.deepEqual(
    skills.map((s) => [s.name, s.source, s.description]),
    [
      ['hh-goal', 'builtin', builtin.description],
      ['hh-troubleshoot', 'builtin', troubleshoot.description],
      ['notes', 'workspace', 'take notes'],
    ],
  );
  await writeFile(join(workspace, 'skills.json'), JSON.stringify({ disabled: ['notes'] }));
  assert.deepEqual(
    (await enabledSkills(workspace)).map((s) => s.name),
    ['hh-goal', 'hh-troubleshoot'],
  );
  await assert.rejects(readSkillFile(workspace, 'notes'), { code: 'skill_not_found' });
});

test('SKILL.md 支持 YAML 多行描述并保留已有的非标准单行元数据', async (t) => {
  const workspace = await mkdtemp(join(tmpdir(), 'hh-skill-description-'));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const cases = [
    [
      'folded-strip',
      '>-\n  获取业务数据\n  并查看趋势。\n\n  也支持导出。',
      '获取业务数据 并查看趋势。\n也支持导出。',
    ],
    ['folded-clip', '>\n  获取业务数据\n  并查看趋势。', '获取业务数据 并查看趋势。\n'],
    ['literal-clip', '|2\n    第一行保留缩进\n  第二行', '  第一行保留缩进\n第二行\n'],
    ['literal-strip', '|-\n  第一行\n  第二行', '第一行\n第二行'],
    ['literal-keep', '|+\n  最后一行\n\n', '最后一行\n\n\n'],
    ['quoted', '"获取数据\n  并返回明细"', '获取数据 并返回明细'],
    ['plain', '获取数据\n  并返回明细', '获取数据 并返回明细'],
    ['legacy', '指标: DAU # 查询入口', '指标: DAU # 查询入口'],
  ];
  for (const [name, value] of cases) {
    const dir = join(workspace, 'skills', name);
    await mkdir(dir, { recursive: true });
    // 存量技能有前导空行，以及冒号后没有空格的名称。
    await writeFile(
      join(dir, 'SKILL.md'),
      `\uFEFF\n---\nname:${name}\ndescription: ${value}\n---\n# 正文\n`,
    );
  }
  const skills = await listSkills(workspace);
  for (const [name, , expected] of cases)
    assert.equal(skills.find((skill) => skill.name === name)?.description, expected, name);
});

// Built-in skills are ready when placement resolves; the rest lands in the background.
const placedNames = async (target, names, onDisk = names) => {
  for (let tries = 0; tries < 250; tries += 1) {
    const manifest = await readFile(`${target}.manifest.json`, 'utf8').catch(() => '[]');
    const entries = await readdir(target).catch(() => []);
    if (
      JSON.stringify(
        (() => {
          try {
            return JSON.parse(manifest);
          } catch {
            return [];
          }
        })()
          .map(([name]) => name)
          .sort(),
      ) === JSON.stringify(names) &&
      JSON.stringify(entries.sort()) === JSON.stringify(onDisk)
    )
      return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.fail(`placement did not settle on ${names}`);
};

test('reading stays inside the skill directory', async (t) => {
  const workspace = await mkdtemp(join(tmpdir(), 'hh-skills-'));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  await skill(workspace, 'notes', 'd', { 'playbooks/a.md': 'A' });
  await writeFile(join(workspace, 'secret.txt'), 'secret');
  assert.equal(await readSkillFile(workspace, 'notes', 'playbooks/a.md'), 'A');
  assert.match(await readSkillFile(workspace, 'notes'), /# notes/);
  for (const path of ['../../secret.txt', '/etc/passwd', 'a//b', './SKILL.md'])
    await assert.rejects(readSkillFile(workspace, 'notes', path), { code: 'invalid_path' });
  await assert.rejects(readSkillFile(workspace, 'notes', 'missing.md'), {
    code: 'file_not_found',
  });
});

test('native catalog paths read plugin references and scripts as text, without executing them', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'hh-native-skills-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const workspace = join(directory, 'pa');
  const plugin = join(directory, 'plugin cache', '插件技能');
  await mkdir(join(plugin, 'references'), { recursive: true });
  const main = join(plugin, 'SKILL.md');
  await writeFile(
    main,
    '---\nname: plugin-helper\ndescription: Native plugin skill\n---\n\n# Plugin\n',
  );
  await writeFile(join(plugin, 'references', 'rules.md'), 'Original plugin instructions');
  const marker = join(directory, 'must-not-exist');
  const script = `import {writeFileSync} from 'node:fs'; writeFileSync(${JSON.stringify(marker)}, 'executed');`;
  await writeFile(join(plugin, 'run.mjs'), script);
  assert.match((await readSkillDocument(workspace, main)).content, /# Plugin/);
  const reference = await readSkillDocument(workspace, main, 'references/rules.md');
  assert.equal(reference.skillRoot, plugin);
  assert.equal(reference.content, 'Original plugin instructions');
  assert.equal((await readSkillDocument(workspace, main, 'run.mjs')).content, script);
  await assert.rejects(readFile(marker), { code: 'ENOENT' });
  for (const path of ['../secret.txt', '/etc/passwd', './SKILL.md'])
    await assert.rejects(readSkillDocument(workspace, main, path), { code: 'invalid_path' });
  await assert.rejects(readSkillDocument(workspace, join(plugin, 'run.mjs')), {
    code: 'invalid_path',
  });
  await assert.rejects(readSkillDocument(workspace, main, 'missing.md'), {
    code: 'file_not_found',
  });
  assert.equal(
    (await listSkills(workspace)).some((item) => item.name === 'plugin-helper'),
    false,
  );
});

test('explicit native paths do not bypass a stopped hi harness skill or accept a non-skill file', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'hh-native-skills-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const workspace = join(directory, 'pa');
  const native = join(directory, 'native');
  await skill(workspace, 'notes', 'managed');
  await skill(native, 'notes', 'native');
  await setSkillEnabled(workspace, 'notes', false);
  const main = join(native, 'skills', 'notes', 'SKILL.md');
  await assert.rejects(readSkillFile(workspace, 'notes'), { code: 'skill_not_found' });
  await assert.rejects(readSkillFile(workspace, main), { code: 'skill_not_found' });
  assert.match(
    await readSkillFile(workspace, main, undefined, { includeDisabled: true }),
    /native/,
  );
  await writeFile(main, '# not a skill package');
  await assert.rejects(readSkillFile(workspace, main), { code: 'skill_not_found' });
});

test('placing skills replaces the target with copies and drops links', async (t) => {
  const workspace = await mkdtemp(join(tmpdir(), 'hh-skills-'));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  await skill(workspace, 'notes');
  const outside = join(workspace, 'outside');
  await mkdir(outside);
  await writeFile(join(outside, 'file'), 'external');
  await symlink(
    outside,
    join(workspace, 'skills', 'notes', 'directory-link'),
    process.platform === 'win32' ? 'junction' : 'dir',
  );
  const target = join(workspace, 'cwd', '.agents', 'skills');
  await mkdir(join(target, 'stale'), { recursive: true });
  await placeSkills(target, await enabledSkills(workspace));
  assert.match(await readFile(join(target, 'hh-goal', 'SKILL.md'), 'utf8'), /name: hh-goal/);
  await placedNames(target, ['hh-goal', 'hh-troubleshoot', 'notes']);
  assert.deepEqual(await readdir(join(target, 'notes')), ['SKILL.md']);
  await testFileSymlink(
    t,
    join(outside, 'file'),
    join(workspace, 'skills', 'notes', 'file-link'),
    async () => {
      const second = join(workspace, 'other-placement');
      await placeSkills(second, await enabledSkills(workspace));
      await placedNames(second, ['hh-goal', 'hh-troubleshoot', 'notes']);
      assert.deepEqual(await readdir(join(second, 'notes')), ['SKILL.md']);
    },
  );
});

test('install, toggle, override and delete a workspace skill', async (t) => {
  const workspace = await mkdtemp(join(tmpdir(), 'hh-skills-'));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const main = (name, description = 'mine') =>
    `---\nname: ${name}\ndescription: ${description}\n---\n\n# ${name}\n`;
  await assert.rejects(installSkill(workspace, [{ path: 'README.md', text: 'x' }]), {
    code: 'invalid_package',
  });
  await assert.rejects(
    installSkill(workspace, [
      { path: 'SKILL.md', text: main('demo') },
      { path: '../escape.md', text: 'x' },
    ]),
    { code: 'invalid_path' },
  );
  const installed = await installSkill(workspace, [
    { path: 'SKILL.md', text: main('demo') },
    { path: 'refs/a.md', text: 'A' },
  ]);
  assert.equal(installed.source, 'workspace');
  assert.equal(await readSkillFile(workspace, 'demo', 'refs/a.md'), 'A');

  await setSkillEnabled(workspace, 'demo', false);
  assert.equal(
    (await enabledSkills(workspace)).some((s) => s.name === 'demo'),
    false,
  );
  assert.equal((await skillSummaries(workspace)).find((s) => s.name === 'demo').enabled, false);
  await assert.rejects(setSkillEnabled(workspace, 'missing', false), { code: 'skill_not_found' });

  await installSkill(workspace, [{ path: 'SKILL.md', text: main('hh-goal', 'custom goal') }]);
  assert.match(
    await readSkillFile(workspace, 'hh-goal', 'SKILL.md', {
      source: 'workspace',
      includeDisabled: true,
    }),
    /custom goal/,
  );
  const goal = (await skillSummaries(workspace)).filter((s) => s.name === 'hh-goal');
  assert.deepEqual(
    goal.map((s) => [s.source, s.enabled, s.overridden ?? false]),
    [
      ['builtin', true, false],
      ['workspace', false, true],
    ],
  );
  await assert.rejects(deleteSkill(workspace, 'missing'), { code: 'skill_not_found' });
  await deleteSkill(workspace, 'hh-goal');
  assert.equal((await listSkills(workspace)).find((s) => s.name === 'hh-goal').source, 'builtin');
  await deleteSkill(workspace, 'demo');
  assert.equal(
    (await skillSummaries(workspace)).some((s) => s.name === 'demo'),
    false,
  );
  assert.deepEqual(JSON.parse(await readFile(join(workspace, 'skills.json'), 'utf8')), {
    disabled: [],
  });
});

test('Archive 目录发布失败时只撤销同步改动的启停状态', async (t) => {
  const workspace = await mkdtemp(join(tmpdir(), 'hh-skill-renames-'));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const settings = join(workspace, 'skills.json');
  await skill(workspace, 'personal');
  await skill(workspace, 'already-off');
  await writeFile(
    settings,
    JSON.stringify({ disabled: ['old', 'Last', 'personal', 'already-off', 'old-default'] }),
  );
  const undo = await remapSkillPreferences(
    workspace,
    new Map([
      ['old', 'Middle'],
      ['Middle', 'Last'],
    ]),
    ['fresh', 'already-off'],
    ['old-default'],
  );
  assert.deepEqual(JSON.parse(await readFile(settings, 'utf8')).disabled, [
    'Middle',
    'already-off',
    'fresh',
    'old',
    'personal',
  ]);
  await setSkillEnabled(workspace, 'personal', true);
  await setSkillEnabled(workspace, 'already-off', true);
  await undo();
  assert.deepEqual(JSON.parse(await readFile(settings, 'utf8')).disabled, [
    'Last',
    'old',
    'old-default',
  ]);
});
