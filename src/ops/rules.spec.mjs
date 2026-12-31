import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fixture } from '../../test/phase2-fixtures.mjs';
import { checkRules, machineEmail, githubRepository, readGithubCliVisibility } from './rules.mjs';
import { parseTrJsonOutput } from './_support.mjs';
import { spawnSync } from 'node:child_process';
// Commit through the real CLI: the registry runs every guard, then the plugin's checked commit.
const CLI = new URL('../../cli.mjs', import.meta.url).href;
const viaCli = (f, args) => spawnSync(process.execPath, ['--input-type=module', '-e',
  `import(${JSON.stringify(CLI)}).then(m => m.run(['node', 'total-recall', 'git', ...${JSON.stringify(args)}])).then(() => process.exit(process.exitCode ?? 0))`],
  { cwd: f.cwd, env: f.env, encoding: 'utf8' });

describe('repository rules', () => {
  let f;
  beforeEach(() => { f = fixture(); f.commit(); vi.spyOn(console, 'log').mockImplementation(() => {}); vi.spyOn(console, 'error').mockImplementation(() => {}); });
  afterEach(() => { f.cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });
  it('rejects workflow files and accepts their removal', async () => {
    mkdirSync(path.join(f.cwd, '.github', 'workflows'), { recursive: true });
    f.write('.github/workflows/check.yml', 'name: prohibited'); f.g('add', '.github');
    expect((await checkRules(['commit'], f.ctx)).refuse).toContain('Workflow');
    f.g('commit', '-qm', 'fixture workflow'); f.g('rm', '.github/workflows/check.yml');
    expect(await checkRules(['commit'], f.ctx)).toBeUndefined();
  });
  it('blocks project records only in public repositories and uses a verified cache on outage', async () => {
    f.g('remote', 'add', 'origin', 'https://github.com/fixture/repo.git');
    mkdirSync(path.join(f.cwd, 'docs', 'projects'), { recursive: true });
    f.write('docs/projects/tracker.md', 'internal'); f.g('add', 'docs');
    f.env.GIT_PLUGIN_TEST_SECRETS = JSON.stringify({github_token:'fixture-token'});
    const api = vi.fn(async () => ({ok:true, json: async () => ({full_name:'fixture/repo',visibility:'public'})}));
    vi.stubGlobal('fetch', api);
    expect((await checkRules(['commit'], f.ctx)).refuse).toContain('public repository');
    f.env.GIT_PLUGIN_TEST_SERVICE_FAIL = '1';
    expect((await checkRules(['commit'], f.ctx)).refuse).toContain('public repository');
    delete f.env.GIT_PLUGIN_TEST_SERVICE_FAIL;
    api.mockImplementation(async () => ({ok:true, json: async () => ({full_name:'fixture/repo',visibility:'private'})}));
    expect(await checkRules(['commit'], f.ctx)).toBeUndefined();
    expect(api).toHaveBeenCalledWith('https://api.github.com/repos/fixture/repo', expect.objectContaining({redirect:'error',headers:expect.objectContaining({Authorization:'Bearer fixture-token'})}));
    f.env.GIT_PLUGIN_TEST_SERVICE_FAIL = '1';
    expect((await checkRules(['commit'], f.ctx)).refuse).toContain('Cannot verify');
  });
  it('uses only live exact official CLI metadata after a REST transport outage', async () => {
    const remote = 'https://github.com/fixture/repo.git';
    f.g('remote','add','origin',remote);
    mkdirSync(path.join(f.cwd,'docs','projects'),{recursive:true});
    f.write('docs/projects/a','internal'); f.g('add','docs');
    f.env.GIT_PLUGIN_TEST_SECRETS=JSON.stringify({github_token:'fixture-token'});
    const data={full_name:'fixture/repo',owner:{login:'fixture'},name:'repo',html_url:'https://github.com/fixture/repo',id:123,private:true,visibility:'private'};
    const run=vi.fn(()=>({status:0,stdout:JSON.stringify(data),stderr:'sensitive fixture diagnostic'}));
    const readCli=vi.fn(destination=>readGithubCliVisibility(destination,{run}));
    vi.stubGlobal('fetch',vi.fn(async()=>{throw Error('fixture transport');}));
    expect(await checkRules(['commit'],f.ctx,{readCli})).toBeUndefined();
    expect(readCli).toHaveBeenCalledWith(remote);
    const [bin,args,options]=run.mock.calls[0];
    expect(bin).toBe('gh');
    expect(args.slice(0,8)).toEqual(['api','--hostname','github.com','--method','GET','--cache','0s','repos/fixture/repo']);
    expect(options).toMatchObject({shell:false,timeout:8000,maxBuffer:65536});
    expect(JSON.stringify(options.env)).not.toContain('fixture-token');
    expect(options.env).not.toHaveProperty('GH_TOKEN');
    expect(options.env).not.toHaveProperty('GITHUB_TOKEN');
    expect(options.env).not.toHaveProperty('GH_CONFIG_DIR');
    for (const bad of [
      {...data,private:false}, {...data,visibility:'internal'}, {...data,name:'renamed'},
      {...data,full_name:'fixture/renamed'}, {...data,owner:{login:'foreign'}},
      {...data,html_url:'https://evil.test/fixture/repo'}, {...data,id:null}
    ]) {
      run.mockReturnValue({status:0,stdout:JSON.stringify(bad)});
      expect((await checkRules(['commit'],f.ctx,{readCli})).refuse).toContain('Cannot verify');
    }
    run.mockReturnValue({status:1,stdout:JSON.stringify(data),stderr:'fixture-token'});
    expect((await checkRules(['commit'],f.ctx,{readCli})).refuse).toContain('Cannot verify');
    run.mockReturnValue({status:0,stdout:JSON.stringify({...data,private:false,visibility:'public'})});
    expect((await checkRules(['commit'],f.ctx,{readCli})).refuse).toContain('public repository');
    expect(readGithubCliVisibility('https://evil.test/fixture/repo',{run})).toBeNull();
  });
  it('does not fallback on Auth denial, throttling, missing repository, malformed or renamed REST response', async()=>{
    f.g('remote','add','origin','https://github.com/fixture/repo.git');
    mkdirSync(path.join(f.cwd,'docs','projects'),{recursive:true});
    f.write('docs/projects/a','internal');f.g('add','docs');
    f.env.GIT_PLUGIN_TEST_SECRETS=JSON.stringify({github_token:'fixture-token'});
    const readCli=vi.fn(()=> 'PRIVATE');
    const fetcher=vi.fn();vi.stubGlobal('fetch',fetcher);
    for(const status of [401,403,404,429]){
      fetcher.mockResolvedValue({ok:false,status});
      expect((await checkRules(['commit'],f.ctx,{readCli})).refuse).toContain('Cannot verify');
    }
    fetcher.mockResolvedValue({ok:true,json:async()=>({full_name:'other/renamed',visibility:'private'})});
    expect((await checkRules(['commit'],f.ctx,{readCli})).refuse).toContain('Cannot verify');
    fetcher.mockResolvedValue({ok:true,json:async()=>{throw Error('invalid body');}});
    expect((await checkRules(['commit'],f.ctx,{readCli})).refuse).toContain('Cannot verify');
    expect(readCli).not.toHaveBeenCalled();
    fetcher.mockResolvedValue({ok:false,status:503});
    expect(await checkRules(['commit'],f.ctx,{readCli})).toBeUndefined();
    expect(readCli).toHaveBeenCalledTimes(1);
  });
  it('rejects arbitrary hosts and credential-bearing URLs without calling Auth or the API', async () => {
    expect(githubRepository('git@github.com:fixture/repo.git')).toEqual({owner:'fixture',name:'repo'});
    expect(githubRepository('https://github.com.evil.test/fixture/repo')).toBeNull();
    expect(githubRepository('https://token@github.com/fixture/repo')).toBeNull();
    expect(githubRepository('https://github.com/fixture/../repo')).toBeNull();
    f.g('remote', 'add', 'origin', 'https://example.invalid/repo.git');
    mkdirSync(path.join(f.cwd, 'docs', 'projects'), { recursive: true });
    f.write('docs/projects/a', 'internal'); f.g('add', 'docs');
    const api = vi.fn(); vi.stubGlobal('fetch', api);
    expect((await checkRules(['commit'], f.ctx)).refuse).toContain('Cannot verify');
    expect(api).not.toHaveBeenCalled();
  });
  it('checks the actual push destination rather than a private origin', async () => {
    f.g('remote','add','origin','https://github.com/fixture/repo.git');
    mkdirSync(path.join(f.cwd,'docs','projects'),{recursive:true});
    f.write('docs/projects/a','internal'); f.g('add','docs'); f.g('commit','-qm','private docs');
    const head = f.g('rev-parse','HEAD').trim();
    const native = f.ctx.git;
    f.ctx.git = (args, options) => {
      if (args[0] === 'push') return {status:0,stdout:'To https://github.com/fixture/public.git\n*\trefs/heads/main:refs/heads/main\t[new branch]\n'};
      if (args[0] === 'ls-remote') return {status:0,stdout:''};
      return native(args,options);
    };
    f.env.GIT_PLUGIN_TEST_SECRETS = JSON.stringify({github_token:'fixture-token'});
    const api = vi.fn(async () => ({ok:true,json:async()=>({full_name:'fixture/public',visibility:'public'})}));
    vi.stubGlobal('fetch',api);
    expect((await checkRules(['push','other','main'],f.ctx)).refuse).toContain('public repository');
    expect(api.mock.calls[0][0]).toBe('https://api.github.com/repos/fixture/public');
    expect(f.g('rev-parse','HEAD').trim()).toBe(head);
  });
  it('refuses unknown visibility without a cache', async () => {
    f.g('remote', 'add', 'origin', 'https://github.com/fixture/repo.git');
    mkdirSync(path.join(f.cwd, 'docs', 'projects'), { recursive: true });
    f.write('docs/projects/a', 'internal'); f.g('add', 'docs');
    f.env.GIT_PLUGIN_TEST_SERVICE_FAIL = '1';
    expect((await checkRules(['commit'], f.ctx)).refuse).toContain('Cannot verify');
  });
  it('checks author overrides, effective environment identity and outgoing history', async () => {
    expect(machineEmail('person@hostname')).toBe(true);
    expect(machineEmail('person@host.local')).toBe(true);
    expect(machineEmail('person@example.com')).toBe(false);
    expect((await checkRules(['commit', '--author=Someone <someone@host.local>'], f.ctx)).refuse).toContain('machine-derived');
    f.env.GIT_AUTHOR_EMAIL = 'person@host.local';
    expect((await checkRules(['commit'], f.ctx)).refuse).toContain('machine-derived');
    f.commit('file', 'bad identity');
    f.env.GIT_AUTHOR_EMAIL = 'person@example.com';
    f.g('init', '--bare', 'remote.git'); f.g('remote', 'add', 'origin', './remote.git');
    expect((await checkRules(['push'], f.ctx)).refuse).toContain('machine-derived');
  });
  it('checks only what the push sends: another local branch with a machine identity does not block it', async () => {
    f.g('init', '--bare', 'remote.git'); f.g('remote', 'add', 'origin', './remote.git');
    f.commit('file', 'base'); f.g('push', '-q', '-u', 'origin', 'HEAD');
    const main = f.g('rev-parse', '--abbrev-ref', 'HEAD').trim();
    f.g('checkout', '-q', '-b', 'old-work');
    f.env.GIT_AUTHOR_EMAIL = 'person@host.local'; f.env.GIT_COMMITTER_EMAIL = 'person@host.local';
    f.commit('file', 'machine identity on another branch');
    f.env.GIT_AUTHOR_EMAIL = 'person@example.com'; f.env.GIT_COMMITTER_EMAIL = 'person@example.com';
    f.g('checkout', '-q', main);
    f.commit('file', 'good work');
    expect(await checkRules(['push'], f.ctx)).toBeUndefined();
    expect((await checkRules(['push', 'origin', 'old-work'], f.ctx)).refuse).toContain('machine-derived');
  });
  it('checks workflow files on the pushed tip only: history that a later commit deleted them from is allowed', async () => {
    f.g('init', '--bare', 'remote.git'); f.g('remote', 'add', 'origin', './remote.git');
    f.commit('file', 'base'); f.g('push', '-q', '-u', 'origin', 'HEAD');
    mkdirSync(path.join(f.cwd, '.github', 'workflows'), { recursive: true });
    f.write('.github/workflows/ci.yml', 'name: upstream'); f.g('add', '.github'); f.g('commit', '-qm', 'upstream ships a workflow');
    // A tip that still holds the workflow is refused.
    expect((await checkRules(['push'], f.ctx)).refuse).toContain('Workflow');
    f.g('rm', '-q', '.github/workflows/ci.yml'); f.g('commit', '-qm', 'merge deletes it');
    // The workflow is only in history now: GitHub cannot run it, so the push is allowed.
    expect(await checkRules(['push'], f.ctx)).toBeUndefined();
    // An already-sent commit that holds a workflow, pushed as a new ref, is still refused.
    const withWorkflow = f.g('rev-parse', 'HEAD~1').trim();
    f.g('push', '-q', 'origin', 'HEAD');
    expect((await checkRules(['push', 'origin', `${withWorkflow}:refs/heads/old`], f.ctx)).refuse).toContain('Workflow');
  });
  it('allows project records in a repository with no remote, where nothing can be published', async () => {
    mkdirSync(path.join(f.cwd, 'docs', 'projects'), { recursive: true });
    f.write('docs/projects/P_AUDIT.md', '# audit'); f.g('add', 'docs');
    expect(await checkRules(['commit', '-m', 'plan'], f.ctx)).toBeUndefined();
  });
  it('allows removing pre-existing docs/projects from a public repository while blocking additions or retained tips', async () => {
    f.g('init', '--bare', 'remote.git');
    f.g('remote', 'add', 'origin', './remote.git');
    const branch = f.g('rev-parse', '--abbrev-ref', 'HEAD').trim();
    mkdirSync(path.join(f.cwd, 'docs', 'projects'), { recursive: true });
    f.write('docs/projects/old.md', 'legacy'); f.g('add', 'docs'); f.g('commit', '-qm', 'legacy docs');
    f.g('push', '-q', '-u', 'origin', 'HEAD');
    // Code commit on top of legacy docs; tip still retains docs/projects/.
    f.write('app.js', 'export const ok = true;\n'); f.g('add', 'app.js'); f.g('commit', '-qm', 'code commit');
    const native = f.ctx.git;
    f.ctx.git = (args, options) => {
      if (args[0] === 'push') return { status: 0, stdout: `To https://github.com/fixture/public.git\n \trefs/heads/${branch}:refs/heads/${branch}\t0000000..1111111\n` };
      if (args[0] === 'ls-remote') return native(['ls-remote', '--', './remote.git'], options);
      return native(args, options);
    };
    f.env.GIT_PLUGIN_TEST_SECRETS = JSON.stringify({ github_token: 'fixture-token' });
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, json: async () => ({ full_name: 'fixture/public', visibility: 'public' }) })));
    // Retained docs/projects at tip is still refused.
    expect((await checkRules(['push'], f.ctx)).refuse).toContain('public repository');
    // Deleting legacy docs/projects makes the tip clean with no docs/projects added/modified in outgoing commits.
    f.g('rm', '-rq', 'docs/projects'); f.g('commit', '-qm', 'remove legacy docs');
    expect(await checkRules(['push'], f.ctx)).toBeUndefined();
    // Adding docs/projects in an outgoing commit and deleting it before tip is still refused.
    mkdirSync(path.join(f.cwd, 'docs', 'projects'), { recursive: true });
    f.write('docs/projects/new.md', 'secret'); f.g('add', 'docs'); f.g('commit', '-qm', 'accidental add');
    f.g('rm', '-rq', 'docs/projects'); f.g('commit', '-qm', 'oops delete');
    expect((await checkRules(['push'], f.ctx)).refuse).toContain('public repository');
  });
  it('checks the checked commit path after staging and does not commit a secret', async () => {
    f.env.GIT_PLUGIN_TEST_SECRETS = JSON.stringify({ KEY: 'test-secret-value' });
    f.write('file', 'test-secret-value');
    const head = f.g('rev-parse', 'HEAD');
    const r = viaCli(f, ['commit', '--all', '-m', 'refuse']);
    expect(r.status).toBe(1);
    expect(f.g('rev-parse', 'HEAD')).toBe(head);
    expect(r.stdout + r.stderr).not.toContain('test-secret-value');
  });
  it('checks native amend flags and leaves the real index unchanged on refusal', async () => {
    f.env.GIT_PLUGIN_TEST_SECRETS = JSON.stringify({ KEY: 'test-secret-value' });
    f.write('file', 'test-secret-value');
    const tree = f.g('write-tree');
    expect(viaCli(f, ['commit', '--amend', '--all', '--no-edit']).status).toBe(1);
    expect(f.g('write-tree')).toBe(tree);
  });
  it('checks every staged path when a commit names only some paths', async () => {
    f.env.GIT_PLUGIN_TEST_SECRETS = JSON.stringify({ KEY: 'test-secret-value' });
    f.write('safe', 'first'); f.g('add', 'safe'); f.g('commit', '-qm', 'track safe');
    f.write('hidden', 'test-secret-value'); f.g('add', 'hidden');
    f.write('safe', 'safe content');
    // git's `commit <paths>` commits only the named paths, so the staged secret stays out and the commit is allowed.
    const r = viaCli(f, ['commit', '-m', 'safe message', 'safe']);
    expect(r.status).toBe(0);
    expect(f.g('show', '--name-only', '--format=', 'HEAD').trim()).toBe('safe');
    expect(r.stdout + r.stderr).not.toContain('test-secret-value');
  });
  it('parses JSON payloads surrounded by leading or trailing NDJSON diagnostic log lines', () => {
    const warn = '{"timestamp":"2026-12-29T08:06:22.701Z","level":"warn","subsystem":"embeddings","message":"embeddings.db > 100 MB"}';
    const payload = '{\n  "ok": true,\n  "found": true,\n  "value": "tok"\n}';
    expect(parseTrJsonOutput(`${warn}\n${payload}\n${warn}\n`)).toEqual({ ok: true, found: true, value: 'tok' });
  });
  it('exempts third-party upstream commits from machine-identity refusal while enforcing fork commit identity', async () => {
    f.env.GIT_AUTHOR_EMAIL = 'contributor@macbook.local';
    f.env.GIT_COMMITTER_EMAIL = 'contributor@macbook.local';
    f.commit('upstream.txt', 'third-party upstream commit');
    const upstreamHead = f.g('rev-parse', 'HEAD').trim();
    f.env.GIT_AUTHOR_EMAIL = 'forker@example.com';
    f.env.GIT_COMMITTER_EMAIL = 'forker@example.com';
    f.commit('fork.txt', 'clean fork commit');
    const tipHead = f.g('rev-parse', 'HEAD').trim();
    f.g('remote', 'add', 'origin', 'https://github.com/forker/fork-repo.git');
    f.g('remote', 'add', 'upstream', 'https://github.com/thirdparty/orig-repo.git');
    const native = f.ctx.git;
    f.ctx.git = (args, options) => {
      if (args[0] === 'push') return { status: 0, stdout: `To https://github.com/forker/fork-repo.git\n*\trefs/heads/main:refs/heads/main\t[new branch]\n` };
      if (args[0] === 'ls-remote' && args[2] === 'https://github.com/forker/fork-repo.git') return { status: 0, stdout: '' };
      if (args[0] === 'ls-remote' && args[2] === 'https://github.com/thirdparty/orig-repo.git') return { status: 0, stdout: `${upstreamHead}\trefs/heads/main\n` };
      return native(args, options);
    };
    expect(await checkRules(['push', 'origin', 'main'], f.ctx)).toBeUndefined();
    // A new fork commit with a machine-derived identity is still refused even with upstream present.
    f.env.GIT_AUTHOR_EMAIL = 'forker@macmini.local';
    f.env.GIT_COMMITTER_EMAIL = 'forker@macmini.local';
    f.commit('bad-fork.txt', 'bad fork commit');
    expect(f.g('rev-parse', 'HEAD~1').trim()).toBe(tipHead);
    expect((await checkRules(['push', 'origin', 'main'], f.ctx)).refuse).toContain('machine-derived');
  });
  it('allows unmodified third-party upstream workflow trees on push while refusing fork workflow edits or additions', async () => {
    mkdirSync(path.join(f.cwd, '.github', 'workflows'), { recursive: true });
    f.write('.github/workflows/ci.yml', 'name: upstream-ci\n');
    f.g('add', '.github');
    f.g('commit', '-qm', 'upstream ships workflow');
    const upstreamHead = f.g('rev-parse', 'HEAD').trim();
    // Fork adds a non-workflow commit on top of unmodified upstream workflows.
    f.commit('AGENTS.md', 'sync instructions');
    f.g('remote', 'add', 'origin', 'https://github.com/forker/fork-repo.git');
    f.g('remote', 'add', 'upstream', 'https://github.com/thirdparty/orig-repo.git');
    const native = f.ctx.git;
    f.ctx.git = (args, options) => {
      if (args[0] === 'push') return { status: 0, stdout: `To https://github.com/forker/fork-repo.git\n*\trefs/heads/main:refs/heads/main\t[new branch]\n` };
      if (args[0] === 'ls-remote' && args[2] === 'https://github.com/forker/fork-repo.git') return { status: 0, stdout: '' };
      if (args[0] === 'ls-remote' && args[2] === 'https://github.com/thirdparty/orig-repo.git') return { status: 0, stdout: `${upstreamHead}\trefs/heads/main\n` };
      return native(args, options);
    };
    expect(await checkRules(['push', 'origin', 'main'], f.ctx)).toBeUndefined();
    // Modifying or adding any workflow file on the fork changes the tree OID and is refused.
    f.write('.github/workflows/fork.yml', 'name: fork-added\n');
    f.g('add', '.github/workflows/fork.yml');
    f.g('commit', '-qm', 'fork adds workflow');
    expect((await checkRules(['push', 'origin', 'main'], f.ctx)).refuse).toContain('Workflow');
  });
});
