import { existsSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { gitText, helpOnly, invocation, prospectiveCommit } from './_support.mjs';
import { isPublicRepository } from './rules.mjs';

const PIN_ONLY_FILES = new Set([
  'package.json',
  'pnpm-lock.yaml',
  'pnpm-workspace.yaml',
  'package-lock.json',
]);

export function isPinOnlyPackageJsonDiff(diffText = '') {
  const changedLines = String(diffText || '')
    .split(/\r?\n/)
    .filter(l => (l.startsWith('+') || l.startsWith('-')) && !l.startsWith('+++') && !l.startsWith('---'));
  if (!changedLines.length) return true;
  return changedLines.every(line =>
    /"(?:total-recall-brain|@gregiteen\/present|present-cli|@gregiteen\/ssss-cli)"\s*:\s*"/.test(line)
  );
}

function isPinOnlyStagedCommit(ctx, changed) {
  if (!changed.length) return false;
  if (!changed.every(file => PIN_ONLY_FILES.has(String(file || '').replace(/\\/g, '/').split('/').pop()))) {
    return false;
  }
  const pkgFiles = changed.filter(file => String(file || '').replace(/\\/g, '/').split('/').pop() === 'package.json');
  for (const pkgFile of pkgFiles) {
    const diff = gitText(ctx, ['diff', '--cached', '-U0', '--', pkgFile]);
    if (!isPinOnlyPackageJsonDiff(diff)) return false;
  }
  return true;
}

/**
 * A Project Manager document: one of the five-document suite files under
 * `docs/projects/<state>/<PROJECT>/` (AUDIT, PRD, ARCHITECTURE, DEVELOPMENT_PLAN,
 * PROJECT_TRACKER). The same rule holds for every repository and every harness,
 * because this guard runs inside the git plugin that owns every commit.
 */
const PROJECT_DOC_NAME_RE = /(?:^|[\/_])(?:PROJECT_)?(?:AUDIT|PRD|ARCHITECTURE|DEVELOPMENT_PLAN|DEV_PLAN|TRACKER)\.md$/i;

export function isProjectDocPath(target) {
  const norm = String(target || '').replace(/\\/g, '/');
  if (!/(?:^|\/)docs\/projects\/(?:in-progress|planned|completed|archived)\/[^/]+\/[^/]+\.md$/i.test(norm)) return false;
  return PROJECT_DOC_NAME_RE.test(norm);
}

export function isActiveTrackedProjectDocPath(target) {
  const norm = String(target || '').replace(/\\/g, '/');
  if (!/(?:^|\/)docs\/projects\/(?:in-progress|planned)\/[^/]+\/[^/]+\.md$/i.test(norm)) return false;
  return PROJECT_DOC_NAME_RE.test(norm);
}

function inspectVaultProjectDocs(ctx) {
  let root = ctx?.cwd || '';
  try { root = gitText(ctx, ['rev-parse', '--show-toplevel']).trim() || root; } catch {}
  if (!root) return { present: false, updatedSinceHead: false };
  const base = path.join(root, '.agent', 'skills', 'total-recall', 'project-docs');
  if (!existsSync(base)) return { present: false, updatedSinceHead: false };
  const docs = [];
  for (const state of ['in-progress', 'planned']) {
    const stateDir = path.join(base, state);
    if (!existsSync(stateDir)) continue;
    let projects = [];
    try { projects = readdirSync(stateDir, { withFileTypes: true }).filter(d => d.isDirectory()); } catch { continue; }
    for (const proj of projects) {
      const projDir = path.join(stateDir, proj.name);
      let files = [];
      try { files = readdirSync(projDir, { withFileTypes: true }).filter(f => f.isFile() && PROJECT_DOC_NAME_RE.test(f.name)); } catch { continue; }
      for (const f of files) docs.push(path.join(projDir, f.name));
    }
  }
  if (!docs.length) return { present: false, updatedSinceHead: false };
  let headCommitMs = 0;
  try {
    const sec = Number(gitText(ctx, ['show', '-s', '--format=%ct', 'HEAD']).trim());
    if (Number.isFinite(sec) && sec > 0) headCommitMs = sec * 1000;
  } catch {}
  const updatedSinceHead = docs.some(p => {
    try { return statSync(p).mtimeMs >= headCommitMs; } catch { return false; }
  });
  return { present: true, updatedSinceHead };
}

function normalizeRelPath(target) {
  return String(target || '').replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
}

function readManifestFromCommit(ctx, changed) {
  const refs = changed.includes('plugin.json') ? [':plugin.json', 'HEAD:plugin.json'] : ['HEAD:plugin.json', ':plugin.json'];
  for (const ref of refs) {
    try {
      const raw = gitText(ctx, ['show', ref]);
      if (!raw.trim()) continue;
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
    } catch { /* not present or unreadable at this ref */ }
  }
  return null;
}

function extractCommitMessages(args = []) {
  const messages = [];
  for (let i = 0; i < args.length; i += 1) {
    const arg = String(args[i] ?? '');
    if (arg === '--') break;
    if ((arg === '-m' || arg === '--message') && i + 1 < args.length) {
      messages.push(String(args[i + 1] ?? ''));
      i += 1;
    } else if (arg.startsWith('--message=')) {
      messages.push(arg.slice('--message='.length));
    } else if (arg.startsWith('-m') && arg.length > 2) {
      messages.push(arg.slice(2));
    }
  }
  return messages.join('\n');
}

export function isNonRuntimePluginPath(file) {
  const norm = normalizeRelPath(file);
  if (!norm) return true;
  if (isProjectDocPath(norm)) return true;
  if (/^(?:docs|openwiki|test|tests|__tests__|\.agent|\.cursor|\.github)\//i.test(norm)) return true;
  if (/(?:^|\/)[^/]+\.(?:test|spec)\.[^/]+$/i.test(norm)) return true;
  if (/^(?:README|CHANGELOG|LICENSE|AGENTS|CLAUDE|INSTRUCTIONS)(?:\.[A-Za-z0-9]+)?$/i.test(norm)) return true;
  if (/^\.(?:gitignore|npmignore|eslintrc.*|prettierrc.*|editorconfig)$/i.test(norm)) return true;
  return false;
}

function matchesDeclaredSkill(file, declaredSkillPaths) {
  const norm = normalizeRelPath(file);
  return declaredSkillPaths.some((skillPath) => {
    const clean = normalizeRelPath(skillPath);
    if (!clean) return false;
    if (norm === clean) return true;
    const baseDir = clean.endsWith('/SKILL.md') ? clean.slice(0, -'/SKILL.md'.length) : clean;
    return Boolean(baseDir) && norm.startsWith(`${baseDir}/`);
  });
}

function matchesPluginHome(file, homeModule) {
  const norm = normalizeRelPath(file);
  if (homeModule && norm === normalizeRelPath(homeModule)) return true;
  if (norm === 'DESIGN.md' || norm === 'ui/DESIGN.md') return true;
  if (/^ui\/chunks\/[^/]+\.md$/i.test(norm)) return true;
  if (/^ui\//i.test(norm)) return true;
  return false;
}

/**
 * Plugin surface guard: in a Present plugin repository (plugin.json present),
 * runtime/CLI/manifest code changes must co-update the plugin's declared SKILL.md
 * and (for non-brick plugins with a declared ui.home module) its Home UI, unless
 * explicitly acknowledged via `Skill-Impact: none` / `Home-Impact: none` commit trailers.
 */
export function checkPluginSurfaceUpdates(ctx, changed, commitArgs = []) {
  const manifest = readManifestFromCommit(ctx, changed);
  if (!manifest) return undefined;

  const declaredSkillPaths = Array.isArray(manifest.skills)
    ? manifest.skills.map((s) => normalizeRelPath(s?.path)).filter(Boolean)
    : [];

  const isBrick = Boolean(
    manifest.brick === true ||
    manifest.kind === 'brick' ||
    manifest.type === 'brick' ||
    manifest.ui === false
  );
  const uiHomeId = typeof manifest.ui?.home === 'string' ? manifest.ui.home.trim() : '';
  const elements = Array.isArray(manifest.ui?.elements) ? manifest.ui.elements : [];
  const homeEl = uiHomeId ? elements.find((el) => el?.id === uiHomeId) : null;
  const homeModule = !isBrick && typeof homeEl?.module === 'string' ? normalizeRelPath(homeEl.module) : null;

  const pluginCodeChanges = changed.filter((file) =>
    !isNonRuntimePluginPath(file) &&
    !matchesDeclaredSkill(file, declaredSkillPaths) &&
    !matchesPluginHome(file, homeModule)
  );
  if (!pluginCodeChanges.length) return undefined;

  const message = extractCommitMessages(commitArgs);
  const skillExempt = /(?:^|\n)\s*Skill-Impact\s*:\s*none\b/i.test(message);
  const homeExempt = /(?:^|\n)\s*Home-Impact\s*:\s*none\b/i.test(message);

  const missing = [];
  if (declaredSkillPaths.length > 0 && !skillExempt && !changed.some((f) => matchesDeclaredSkill(f, declaredSkillPaths))) {
    missing.push(`plugin skill (${declaredSkillPaths.join(', ')})`);
  }
  if (homeModule && !homeExempt && !changed.some((f) => matchesPluginHome(f, homeModule))) {
    missing.push(`plugin Home UI (${homeModule})`);
  }
  if (!missing.length) return undefined;

  const sample = `${pluginCodeChanges.slice(0, 5).join(', ')}${pluginCodeChanges.length > 5 ? `, and ${pluginCodeChanges.length - 5} more` : ''}`;
  return {
    refuse: `Plugin skill/Home not updated: this commit changes plugin code (${sample}) without updating ${missing.join(' and ')}. Update ${missing.join(' and ')} in the same commit, or add "Skill-Impact: none" / "Home-Impact: none" to the commit message if this is a pure internal change with no user-facing or CLI impact.`,
  };
}

/**
 * Documentation guard: a commit that changes code but leaves the owning project's
 * documents untouched is refused. The project documents are what agents read first
 * and update when behavior, contracts, or architecture change; this is the commit-
 * time half of that rule.
 *
 * For Present plugin repositories (`plugin.json`), runtime/CLI/manifest changes must
 * also update the plugin's declared SKILL.md and Home UI (unless explicitly marked
 * with `Skill-Impact: none` / `Home-Impact: none`).
 *
 * A changed file is a "code" change when it is not one of the Project Manager
 * documents and not documentation that the project itself keeps (AGENTS.md,
 * CLAUDE.md, README.md, docs/ outside docs/projects). A commit that only touches
 * docs passes, and a commit that touches both code and a project doc passes.
 *
 * The repository must already have a project document suite; a repository with no
 * docs/projects suite is not held to this rule (it has nothing to update).
 */
export async function checkDocs(args, ctx) {
  const call = invocation(args, ctx);
  if (call.command !== 'commit' || helpOnly(args)) return;
  let prospective;
  try {
    prospective = prospectiveCommit(call.ctx, call.args);
    call.ctx = prospective.ctx;
    const changed = gitText(call.ctx, ['diff', '--cached', '--name-only', '--diff-filter=ACMRT', '-z', '--']).split('\0').filter(Boolean);
    if (!changed.length) return;
    // Fleet dependency pin alignment commits (strictly Present/SSSS pin metadata + lockfiles) do not alter project behavior.
    if (isPinOnlyStagedCommit(call.ctx, changed)) return;

    const pluginSurfaceRefusal = checkPluginSurfaceUpdates(call.ctx, changed, call.args);
    if (pluginSurfaceRefusal) return pluginSurfaceRefusal;

    let docSuite = [];
    try {
      docSuite = [...new Set(
        gitText(call.ctx, ['ls-tree', '-r', '--name-only', 'HEAD', '--', 'docs/projects']).split('\n').filter(Boolean)
      )];
    } catch { /* no HEAD yet or no docs tree; fall back to the changed set only */ }
    const vaultDocs = inspectVaultProjectDocs(call.ctx);
    const hasTrackedActiveSuite = changed.some(isProjectDocPath) || docSuite.some(isActiveTrackedProjectDocPath);
    if (!vaultDocs.present && !hasTrackedActiveSuite) return;
    const touchesProjectDoc = changed.some(isProjectDocPath) || (vaultDocs.present && vaultDocs.updatedSinceHead);
    const codeChanges = changed.filter(file => !isProjectDocPath(file));
    if (touchesProjectDoc || !codeChanges.length) return;
    // Public repositories cannot commit internal docs/projects/ records (enforced by rules.mjs).
    if (!vaultDocs.present && await isPublicRepository(call.ctx)) return;
    const whereHint = vaultDocs.present
      ? '.agent/skills/total-recall/project-docs/<state>/<PROJECT>/ (via present project-manager doc or log)'
      : 'docs/projects/<state>/<PROJECT>/';
    return {
      refuse: `Project documents were not updated: this commit changes code (${codeChanges.slice(0, 5).join(', ')}${codeChanges.length > 5 ? `, and ${codeChanges.length - 5} more` : ''}) but no Project Manager document under ${whereHint} (AUDIT, PRD, ARCHITECTURE, DEVELOPMENT_PLAN, PROJECT_TRACKER). Update the owning project's documents, then commit again.`,
    };
  } catch (error) {
    return { refuse: `Documentation guard could not complete: ${error.message}` };
  } finally { prospective?.cleanup(); }
}

export const guards = [{ name: 'docs', before: checkDocs }];
