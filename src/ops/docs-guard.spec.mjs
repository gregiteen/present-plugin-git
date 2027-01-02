import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fixture } from '../../test/phase2-fixtures.mjs';
import { checkDocs, isProjectDocPath } from './docs-guard.mjs';

const DOC = 'docs/projects/in-progress/APP/APP_AUDIT.md';
const PLAN = 'docs/projects/in-progress/APP/APP_DEVELOPMENT_PLAN.md';

describe('documentation guard', () => {
  let f;
  beforeEach(() => {
    f = fixture();
    mkdirSync(path.join(f.cwd, 'docs', 'projects', 'in-progress', 'APP'), { recursive: true });
    mkdirSync(path.join(f.cwd, 'src'), { recursive: true });
    f.write('README.md', '# app\n');
    f.write(DOC, '# Audit\n');
    f.write(PLAN, '# Plan\n');
    f.g('add', '.');
    f.commit();
  });
  afterEach(() => { f.cleanup(); vi.unstubAllGlobals(); });

  it('identifies Project Manager document paths', () => {
    expect(isProjectDocPath(DOC)).toBe(true);
    expect(isProjectDocPath('docs/projects/planned/X/X_PRD.md')).toBe(true);
    expect(isProjectDocPath('docs/projects/in-progress/X/X_ARCHITECTURE.md')).toBe(true);
    expect(isProjectDocPath('docs/projects/in-progress/X/X_TRACKER.md')).toBe(true);
    expect(isProjectDocPath('docs/projects/in-progress/X/X_PROJECT_TRACKER.md')).toBe(true);
    expect(isProjectDocPath('src/app.mjs')).toBe(false);
    expect(isProjectDocPath('docs/guide.md')).toBe(false);
    expect(isProjectDocPath('docs/projects/in-progress/X/notes.md')).toBe(false);
  });

  it('refuses a code-only commit when the repository has a project doc suite', async () => {
    f.write('src/app.mjs', 'export const x = 1;\n');
    f.g('add', 'src');
    expect((await checkDocs(['commit', '-m', 'code'], f.ctx))?.refuse).toContain('Project documents were not updated');
  });

  it('allows a code-only commit when the repository is public (docs/projects prohibited by rules)', async () => {
    f.g('remote', 'add', 'origin', 'https://github.com/fixture/public-repo.git');
    f.env.GIT_PLUGIN_TEST_SECRETS = JSON.stringify({ github_token: 'fixture-token' });
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, json: async () => ({ full_name: 'fixture/public-repo', visibility: 'public' }) })));
    f.write('src/app.mjs', 'export const x = 1;\n');
    f.g('add', 'src');
    expect(await checkDocs(['commit', '-m', 'code'], f.ctx)).toBeUndefined();
  });

  it('allows a commit that updates both code and a project document', async () => {
    f.write('src/app.mjs', 'export const x = 1;\n');
    f.write(DOC, '# Audit\nUpdated\n');
    f.g('add', '.');
    expect(await checkDocs(['commit', '-m', 'code and docs'], f.ctx)).toBeUndefined();
  });

  it('allows a commit that changes only project documents', async () => {
    f.write(DOC, '# Audit\nUpdated\n');
    f.g('add', 'docs');
    expect(await checkDocs(['commit', '-m', 'docs'], f.ctx)).toBeUndefined();
  });

  it('does not hold a repository without any project doc suite', async () => {
    const plain = fixture();
    try {
      mkdirSync(path.join(plain.cwd, 'src'), { recursive: true });
      plain.write('src/app.mjs', 'export const x = 1;\n');
      plain.g('add', 'src');
      expect(await checkDocs(['commit', '-m', 'code'], plain.ctx)).toBeUndefined();
    } finally { plain.cleanup(); }
  });

  it('allows a pin-only Present/SSSS dependency alignment commit without touching project docs', async () => {
    f.write('package.json', JSON.stringify({ name: 'app', dependencies: { 'total-recall-brain': '^3.52.45', '@gregiteen/ssss-cli': '^0.12.26' } }, null, 2) + '\n');
    f.write('package-lock.json', '{\n  "lockfileVersion": 3\n}\n');
    f.write(DOC, '# Audit\nInit\n');
    f.g('add', '.');
    f.commit();

    f.write('package.json', JSON.stringify({ name: 'app', dependencies: { 'total-recall-brain': '^3.52.46', '@gregiteen/ssss-cli': '^0.12.27' } }, null, 2) + '\n');
    f.write('package-lock.json', '{\n  "lockfileVersion": 3,\n  "updated": true\n}\n');
    f.g('add', 'package.json', 'package-lock.json');
    expect(await checkDocs(['commit', '-m', 'chore(deps): align Present pin metadata'], f.ctx)).toBeUndefined();
  });

  it('refuses a package.json commit that alters non-pin dependencies without updating project docs', async () => {
    f.write('package.json', JSON.stringify({ name: 'app', dependencies: { 'total-recall-brain': '^3.52.45', lodash: '^4.17.20' } }, null, 2) + '\n');
    f.write(DOC, '# Audit\nInit\n');
    f.g('add', '.');
    f.commit();

    f.write('package.json', JSON.stringify({ name: 'app', dependencies: { 'total-recall-brain': '^3.52.46', lodash: '^4.17.21' } }, null, 2) + '\n');
    f.g('add', 'package.json');
    expect((await checkDocs(['commit', '-m', 'chore(deps): bump lodash'], f.ctx))?.refuse).toContain('Project documents were not updated');
  });

  it('does not run for non-commit commands or help', async () => {
    expect(await checkDocs(['push'], f.ctx)).toBeUndefined();
    expect(await checkDocs(['commit', '-h'], f.ctx)).toBeUndefined();
  });

  it('supports vault-backed .agent/skills/total-recall/project-docs/ suites without mutating archived tracked docs', async () => {
    const v = fixture();
    try {
      const { utimesSync } = await import('node:fs');
      mkdirSync(path.join(v.cwd, 'docs', 'projects', 'archived', 'OLD'), { recursive: true });
      mkdirSync(path.join(v.cwd, '.agent', 'skills', 'total-recall', 'project-docs', 'in-progress', 'APP'), { recursive: true });
      mkdirSync(path.join(v.cwd, 'src'), { recursive: true });
      v.write('.gitignore', '.agent/\n');
      v.write('docs/projects/archived/OLD/OLD_PROJECT_TRACKER.md', '# Archived\n');
      const vaultTracker = path.join(v.cwd, '.agent', 'skills', 'total-recall', 'project-docs', 'in-progress', 'APP', 'APP_PROJECT_TRACKER.md');
      v.write('.agent/skills/total-recall/project-docs/in-progress/APP/APP_PROJECT_TRACKER.md', '# Active\n');
      v.g('add', '.');
      v.commit();

      const oldTime = new Date(Date.now() - 120_000);
      utimesSync(vaultTracker, oldTime, oldTime);
      v.write('src/app.mjs', 'export const x = 2;\n');
      v.g('add', 'src');
      expect((await checkDocs(['commit', '-m', 'feat: code without vault doc update'], v.ctx))?.refuse).toContain('Project documents were not updated');

      const freshTime = new Date(Date.now() + 2_000);
      utimesSync(vaultTracker, freshTime, freshTime);
      expect(await checkDocs(['commit', '-m', 'feat: code with vault doc update'], v.ctx)).toBeUndefined();
    } finally {
      v.cleanup();
    }
  });

  describe('plugin skill and Home UI co-update guard', () => {
    function initPluginRepo({ brick = false } = {}) {
      mkdirSync(path.join(f.cwd, 'skills', 'demo'), { recursive: true });
      mkdirSync(path.join(f.cwd, 'ui'), { recursive: true });
      const manifest = {
        id: 'demo',
        name: 'Demo',
        version: '0.1.0',
        ...(brick ? { brick: true } : {
          ui: {
            home: 'demo-home',
            elements: [{ id: 'demo-home', kind: 'panel', module: './ui/home.js' }],
          },
        }),
        skills: [{ id: 'demo', path: './skills/demo/SKILL.md' }],
      };
      f.write('plugin.json', JSON.stringify(manifest, null, 2) + '\n');
      f.write('cli.mjs', 'export const v = 1;\n');
      f.write('skills/demo/SKILL.md', '---\nname: demo\n---\n# Demo\n');
      if (!brick) f.write('ui/home.js', 'export default class DemoHome {}\n');
      f.g('add', '.');
      f.commit();
    }

    it('refuses plugin code changes when neither SKILL.md nor Home UI is updated', async () => {
      initPluginRepo();
      f.write('cli.mjs', 'export const v = 2;\n');
      f.write(DOC, '# Audit\nUpdated\n');
      f.g('add', '.');
      const res = await checkDocs(['commit', '-m', 'feat: update cli'], f.ctx);
      expect(res?.refuse).toContain('Plugin skill/Home not updated');
      expect(res?.refuse).toContain('skills/demo/SKILL.md');
      expect(res?.refuse).toContain('ui/home.js');
    });

    it('refuses plugin code changes when SKILL.md is updated but Home UI is omitted', async () => {
      initPluginRepo();
      f.write('cli.mjs', 'export const v = 2;\n');
      f.write('skills/demo/SKILL.md', '---\nname: demo\n---\n# Demo v2\n');
      f.write(DOC, '# Audit\nUpdated\n');
      f.g('add', '.');
      const res = await checkDocs(['commit', '-m', 'feat: update cli and skill'], f.ctx);
      expect(res?.refuse).toContain('Plugin skill/Home not updated');
      expect(res?.refuse).toContain('ui/home.js');
      expect(res?.refuse).not.toContain('skills/demo/SKILL.md');
    });

    it('allows plugin code changes when both SKILL.md and Home UI are updated', async () => {
      initPluginRepo();
      f.write('cli.mjs', 'export const v = 2;\n');
      f.write('skills/demo/SKILL.md', '---\nname: demo\n---\n# Demo v2\n');
      f.write('ui/home.js', 'export default class DemoHome { v = 2; }\n');
      f.write(DOC, '# Audit\nUpdated\n');
      f.g('add', '.');
      expect(await checkDocs(['commit', '-m', 'feat: update cli, skill, and home'], f.ctx)).toBeUndefined();
    });

    it('exempts brick plugins from Home UI while still requiring SKILL.md', async () => {
      initPluginRepo({ brick: true });
      f.write('cli.mjs', 'export const v = 2;\n');
      f.write(DOC, '# Audit\nUpdated\n');
      f.g('add', '.');
      const refused = await checkDocs(['commit', '-m', 'feat: brick update'], f.ctx);
      expect(refused?.refuse).toContain('skills/demo/SKILL.md');
      expect(refused?.refuse).not.toContain('Home UI');

      f.write('skills/demo/SKILL.md', '---\nname: demo\n---\n# Demo brick v2\n');
      f.g('add', 'skills/demo/SKILL.md');
      expect(await checkDocs(['commit', '-m', 'feat: brick update with skill'], f.ctx)).toBeUndefined();
    });

    it('allows test-only commits in a plugin repo without touching SKILL.md or Home UI', async () => {
      initPluginRepo();
      mkdirSync(path.join(f.cwd, 'test'), { recursive: true });
      f.write('test/cli.test.mjs', 'export const ok = true;\n');
      f.write(DOC, '# Audit\nUpdated\n');
      f.g('add', '.');
      expect(await checkDocs(['commit', '-m', 'test: add coverage'], f.ctx)).toBeUndefined();
    });

    it('allows explicit Skill-Impact: none and Home-Impact: none trailers for pure internal refactors', async () => {
      initPluginRepo();
      f.write('cli.mjs', 'export const v = 2;\n');
      f.write(DOC, '# Audit\nUpdated\n');
      f.g('add', '.');
      expect(await checkDocs(['commit', '-m', 'refactor: internal cleanup\n\nSkill-Impact: none\nHome-Impact: none'], f.ctx)).toBeUndefined();
    });
  });
});
