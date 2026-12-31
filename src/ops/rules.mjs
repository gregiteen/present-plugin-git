import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import os from 'node:os';
import { parseArgs } from 'node:util';
import { collectAudit, collectIdentity, isPassthrough } from '../../cli.mjs';
import { checkSecrets } from './secret-firewall.mjs';
import { failure, gitText, helpOnly, invocation, outgoingPush, output, prospectiveCommit, repoId, stateStore, trJson } from './_support.mjs';

const isWorkflow = file => file === '.github/workflows' || file.startsWith('.github/workflows/');

export const machineEmail = address => {
  const domain = address.split('@')[1]?.toLowerCase();
  return !domain || !domain.includes('.') || /\.(local|lan|home|internal|localdomain)$/.test(domain) || domain === 'localhost';
};

// Only send the Auth credential to GitHub's fixed API origin. Reject ambiguous
// paths, embedded credentials and unknown providers rather than guessing privacy.
export function githubRepository(remote) {
  if (typeof remote !== 'string') return null;
  const match = /^(?:https:\/\/github\.com\/|ssh:\/\/git@github\.com\/|git@github\.com:)([A-Za-z0-9][A-Za-z0-9-]*)\/([A-Za-z0-9_.-]+)$/i.exec(remote.trim());
  if (!match) return null;
  const name = match[2].replace(/\.git$/i, '');
  if (!name || name === '.' || name === '..') return null;
  return { owner: match[1], name };
}

/** Fixed GitHub CLI metadata request after a REST transport outage. No auth token
 * is passed to the subprocess and no diagnostic is returned. Resolve gh only
 * through host system install paths, never a repository-controlled PATH/config.
 */
export function readGithubCliVisibility(destination, { run = spawnSync } = {}) {
  const target = githubRepository(destination);
  if (!target) return null;
  const full = target.owner + '/' + target.name;
  const args = ['api', '--hostname', 'github.com', '--method', 'GET', '--cache', '0s', 'repos/' + full,
    '--jq', '{full_name,owner:{login:.owner.login},name,private,visibility,html_url,id}'];
  const env = { HOME: os.homedir(), PATH: '/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/opt/local/bin',
    GH_HOST: 'github.com', GH_PROMPT_DISABLED: '1', GH_NO_UPDATE_NOTIFIER: '1', GH_PAGER: 'cat', NO_COLOR: '1' };
  try {
    const result = run('gh', args, { cwd: os.homedir(), env, encoding: 'utf8', shell: false,
      stdio: ['ignore', 'pipe', 'pipe'], timeout: 8000, maxBuffer: 64 * 1024 });
    if (result.error || result.signal || result.status !== 0 || !result.stdout) return null;
    const data = JSON.parse(result.stdout);
    const same = (value, expected) => typeof value === 'string' && value.toLowerCase() === expected.toLowerCase();
    if (!same(data.full_name, full) || !same(data.owner?.login, target.owner) || !same(data.name, target.name) ||
        !same(data.html_url, 'https://github.com/' + full) || !Number.isSafeInteger(data.id) || data.id < 1) return null;
    if (data.visibility === 'private' && data.private === true) return 'PRIVATE';
    if (data.visibility === 'public' && data.private === false) return 'PUBLIC';
    // An ambiguous/internal result from the alternate transport grants no access.
    return null;
  } catch { return null; }
}

async function visibility(ctx, destination, readCli = readGithubCliVisibility) {
  const target = githubRepository(destination);
  if (!target) throw new Error('Cannot verify repository visibility for internal project records');
  const repository = repoId(ctx);
  const remote = createHash('sha256').update(destination).digest('hex');
  let store;
  let cached;
  try {
    store = await stateStore(ctx, 'visibility');
    cached = store.read({})[repository];
  } catch { /* Live visibility can still prove the rule. */ }
  let value, transportUnavailable = false;
  try {
    let secret = trJson(ctx, ['auth', 'secret', 'get', 'github_token', '--json']);
    if (!secret.found) {
      try { secret = trJson(ctx, ['auth', 'secret', 'get', 'github_token', '--scope', 'global', '--json']); }
      catch { /* preserve primary check outcome */ }
    }
    if (!secret.found || typeof secret.value !== 'string' || !secret.value || /[\r\n\0]/.test(secret.value)) throw new Error('Auth unavailable');
    let response;
    try { response = await fetch('https://api.github.com/repos/' + encodeURIComponent(target.owner) + '/' + encodeURIComponent(target.name), {
      headers: { Authorization: 'Bearer ' + secret.value, Accept: 'application/vnd.github+json', 'User-Agent': 'Total-Recall-Git' },
      redirect: 'error', signal: AbortSignal.timeout(15000),
    }); } catch { transportUnavailable = true; }
    if (response && response.status >= 500) transportUnavailable = true;
    if (response?.ok) {
      const data = await response.json();
      if (typeof data.full_name === 'string' && data.full_name.toLowerCase() === (target.owner + '/' + target.name).toLowerCase()) {
        value = data.visibility?.toUpperCase();
      }
    }
  } catch { /* Never include HTTP or Auth diagnostics in guard output. */ }
  // Auth/HTTP denial, malformed JSON and identity mismatch are not transport outages.
  if (transportUnavailable) {
    try {
      const alternate = readCli(destination);
      if (['PUBLIC', 'PRIVATE'].includes(alternate)) value = alternate;
    } catch { /* Alternate diagnostics may contain credentials. */ }
  }
  if (['PUBLIC', 'PRIVATE', 'INTERNAL'].includes(value)) {
    if (store) {
      try {
        const cache = store.read({});
        cache[repository] = { value, remote, checkedAt: new Date().toISOString() };
        store.write(cache);
      } catch { /* A verified live result is sufficient. */ }
    }
    return value;
  }
  // Cached public status can deny a push. Never use stale private status to
  // authorize disclosure after a repository may have become public.
  if (cached?.remote === remote && cached.value === 'PUBLIC' &&
      Date.now() - Date.parse(cached.checkedAt) < 24 * 60 * 60 * 1000) return cached.value;
  throw new Error('Cannot verify repository visibility for internal project records');
}

function commitDestinations(ctx) {
  if (!String(ctx.git(['remote']).stdout || '').trim()) return [];
  const result = ctx.git(['remote', 'get-url', '--push', '--all', 'origin']);
  if (result.status !== 0) throw new Error('Cannot verify repository visibility for internal project records');
  return String(result.stdout || '').trim().split('\n').filter(Boolean);
}

export async function isPublicRepository(ctx, { readCli = readGithubCliVisibility } = {}) {
  try {
    const destinations = commitDestinations(ctx);
    for (const destination of destinations) {
      if (await visibility(ctx, destination, readCli) === 'PUBLIC') return true;
    }
  } catch { /* Fail closed to false so private/offline repos keep the docs guard. */ }
  return false;
}

export async function checkRules(args, ctx, { readCli = readGithubCliVisibility } = {}) {
  const call = invocation(args, ctx);
  if (!['commit', 'push'].includes(call.command) || helpOnly(args)) return;
  let prospective;
  try {
    const paths = new Set();
    let destinations;
    // GitHub reads workflows only from the commit a ref points to, so a push is checked on
    // its tips; history may carry an upstream's workflows that a later merge deleted.
    const workflowPaths = new Set();
    const checkIdentity = text => {
      const emails = [...text.matchAll(/<([^<>\s]+)>/g)].map(m => m[1]);
      if (!emails.length || emails.some(machineEmail)) throw new Error('Refusing a machine-derived identity');
    };
    if (call.command === 'commit') {
      prospective = prospectiveCommit(call.ctx, call.args);
      call.ctx = prospective.ctx;
      for (const type of ['GIT_AUTHOR_IDENT', 'GIT_COMMITTER_IDENT']) checkIdentity(gitText(call.ctx, ['var', type]));
      const authorAt = call.args.findIndex(a => a === '--author');
      const author = authorAt >= 0 ? call.args[authorAt + 1] : call.args.find(a => a.startsWith('--author='))?.slice(9);
      if (author) checkIdentity(author);
      // --amend and -C/-c reuse identities from history unless reset-author is set.
      if (!call.args.includes('--reset-author')) {
        const reuseAt = call.args.findIndex(a => ['-C', '-c', '--reuse-message', '--reedit-message'].includes(a));
        const reuse = reuseAt >= 0 ? call.args[reuseAt + 1] : call.args.find(a => /^--(reuse|reedit)-message=/.test(a))?.split('=').slice(1).join('=');
        if (reuse || call.args.includes('--amend')) checkIdentity(gitText(call.ctx, ['show', '-s', '--format=%an <%ae>', reuse || 'HEAD']));
      }
      for (const file of gitText(call.ctx, ['diff', '--cached', '--name-only', '--diff-filter=ACMRT', '-z', '--']).split('\0').filter(Boolean)) {
        paths.add(file);
        workflowPaths.add(file);
      }
    } else {
      const { commits, tips, destinations: actualDestinations } = outgoingPush(call.ctx, call.args);
      destinations = actualDestinations;
      const tipSet = new Set(tips || commits);
      // Commits already advertised by a verified third-party `upstream` GitHub remote were
      // authored outside this fork; still check all fork-authored commits and require any
      // `.github/workflows` tree at a pushed tip to match an unmodified upstream tree OID.
      let identityCommits = new Set(commits);
      const upstreamWorkflowTrees = new Set();
      const workflowTreeAt = rev => {
        const parsed = call.ctx.git(['rev-parse', '--verify', '-q', `${rev}:.github/workflows`]);
        const oid = String(parsed.stdout || '').trim();
        return parsed.status === 0 && /^[a-f0-9]{40,64}$/.test(oid) ? oid : null;
      };
      const tipWorkflowTrees = new Map();
      for (const tip of tipSet) {
        const treeOid = workflowTreeAt(tip);
        if (treeOid) tipWorkflowTrees.set(tip, treeOid);
      }
      const upstreamUrl = call.ctx.git(['remote', 'get-url', 'upstream']);
      const upstreamRepo = upstreamUrl.status === 0 ? githubRepository(String(upstreamUrl.stdout || '').trim()) : null;
      const destRepos = (destinations || []).map(githubRepository);
      if (upstreamRepo && destRepos.length && destRepos.every(d => d && d.owner.toLowerCase() !== upstreamRepo.owner.toLowerCase())) {
        const upstreamLs = call.ctx.git(['ls-remote', '--', String(upstreamUrl.stdout || '').trim()]);
        if (upstreamLs.status === 0) {
          const advertisedOids = [...new Set(String(upstreamLs.stdout || '').split('\n').map(l => l.split(/\s+/)[0]).filter(oid => /^[a-f0-9]{40,64}$/.test(oid)))];
          const trackedRefs = advertisedOids.length ? call.ctx.git(['for-each-ref', '--format=%(objectname)', 'refs/remotes/upstream']) : { status: 1, stdout: '' };
          const trackedOids = trackedRefs.status === 0 ? String(trackedRefs.stdout || '').split('\n').map(s => s.trim()).filter(oid => /^[a-f0-9]{40,64}$/.test(oid)) : [];
          const upstreamOids = [...new Set([...advertisedOids, ...trackedOids])]
            .filter(oid => call.ctx.git(['cat-file', '-e', `${oid}^{commit}`]).status === 0);
          if (upstreamOids.length && tipSet.size) {
            const own = gitText(call.ctx, ['rev-list', ...tipSet, '--not', ...upstreamOids, '--']).trim().split('\n').filter(Boolean);
            identityCommits = new Set(own);
            if (tipWorkflowTrees.size) {
              const needed = new Set(tipWorkflowTrees.values());
              for (const u of upstreamOids) {
                const treeOid = workflowTreeAt(u);
                if (treeOid) {
                  upstreamWorkflowTrees.add(treeOid);
                  needed.delete(treeOid);
                  if (!needed.size) break;
                }
              }
              if (needed.size) {
                for (const tip of tipWorkflowTrees.keys()) {
                  if (!needed.has(tipWorkflowTrees.get(tip))) continue;
                  for (const u of upstreamOids) {
                    const mb = call.ctx.git(['merge-base', tip, u]);
                    const mbOid = String(mb.stdout || '').trim();
                    if (mb.status !== 0 || !/^[a-f0-9]{40,64}$/.test(mbOid)) continue;
                    const treeOid = workflowTreeAt(mbOid);
                    if (treeOid) {
                      upstreamWorkflowTrees.add(treeOid);
                      needed.delete(treeOid);
                      if (!needed.has(tipWorkflowTrees.get(tip))) break;
                    }
                  }
                }
              }
            }
          }
        }
      }
      const hasApprovedUpstreamWorkflows = tip => {
        const treeOid = tipWorkflowTrees.get(tip);
        return Boolean(treeOid && upstreamWorkflowTrees.has(treeOid));
      };
      for (const commit of commits) {
        if (identityCommits.has(commit)) {
          checkIdentity(gitText(call.ctx, ['show', '-s', '--format=%an <%ae>%n%cn <%ce>', commit]));
        }
        for (const file of gitText(call.ctx, ['diff-tree', '--root', '--no-commit-id', '-r', '--name-only', '--diff-filter=ACMRT', '-z', commit]).split('\0').filter(Boolean)) {
          paths.add(file);
        }
        if (tipSet.has(commit)) {
          const allowUpstreamWf = hasApprovedUpstreamWorkflows(commit);
          for (const file of gitText(call.ctx, ['ls-tree', '-r', '--name-only', '-z', commit]).split('\0').filter(Boolean)) {
            paths.add(file);
            if (!allowUpstreamWf || !isWorkflow(file)) workflowPaths.add(file);
          }
        }
      }
      // A tip the remote already has sends no commits but still moves a ref.
      for (const tip of tipSet) {
        if (commits.includes(tip)) continue;
        const allowUpstreamWf = hasApprovedUpstreamWorkflows(tip);
        for (const file of gitText(call.ctx, ['ls-tree', '-r', '--name-only', '-z', tip]).split('\0').filter(Boolean)) {
          paths.add(file);
          if (!allowUpstreamWf || !isWorkflow(file)) workflowPaths.add(file);
        }
      }
    }
    if ([...workflowPaths].some(isWorkflow)) return { refuse: 'Workflow files are prohibited (.github/workflows)' };
    if ([...paths].some(file => file.startsWith('docs/projects/'))) {
      if (call.command === 'commit') destinations = commitDestinations(call.ctx);
      if (!Array.isArray(destinations) || (call.command === 'push' && !destinations.length)) {
        throw new Error('Cannot verify repository visibility for internal project records');
      }
      for (const destination of destinations) {
        if (await visibility(call.ctx, destination, readCli) === 'PUBLIC') return { refuse: 'Internal project records cannot enter a public repository (docs/projects)' };
      }
    }
  } catch (error) { return { refuse: error.message }; }
  finally { prospective?.cleanup(); }
}

export const guards = [{ name: 'rules', before: checkRules }];
