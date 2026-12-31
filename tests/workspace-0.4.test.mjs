/**
 * DSH 0.4 workspace environment (multi directory resources):
 * - resolveSessionCwd follows session → workspace → default environment → resources
 * - init reports workspaceDirs + workspaceRepos (primary first, extra directories)
 * - a repository in an extra directory can be targeted by its absolute root
 *   (validated inside an allowed workspace resource); arbitrary paths stay 400.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import http from 'node:http';
import { createHandler } from '../lib/routes.js';
import { resolveSessionCwd } from '../lib/git-service.js';

let root, primary, extra, outside, server, port;

function git(cwd, args) {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8' });
  assert.equal(r.status, 0, `git ${args.join(' ')} 失败: ${r.stderr}`);
  return r.stdout;
}

function initRepo(dir) {
  mkdirSync(dir, { recursive: true });
  git(dir, ['init', '-b', 'main']);
  git(dir, ['config', 'user.email', 't@example.com']);
  git(dir, ['config', 'user.name', 'Tester']);
  writeFileSync(path.join(dir, 'a.txt'), 'x\n');
  git(dir, ['add', '.']);
  git(dir, ['commit', '-m', 'c1']);
}

let workspace, registry, ctx;

before(async () => {
  root = realpathSync(mkdtempSync(path.join(tmpdir(), 'sgg-ws04-')));
  primary = path.join(root, 'main-repo');
  extra = path.join(root, 'extra');
  outside = path.join(root, 'outside-repo');
  initRepo(primary);
  initRepo(path.join(extra, 'extra-repo'));
  initRepo(outside);
  workspace = { id: 'w1', title: 'W', defaultEnvironmentId: 'e1', sessionIds: ['s-04'] };
  const envs = {
    get: (id) => (id === 'e1' ? { id: 'e1', resources: [
      { kind: 'dir', path: primary },
      { kind: 'dir', path: extra },
    ] } : undefined),
    mainDirectory: () => primary,
  };
  registry = { list: () => [workspace], resolveBySession: (id) => (id === 's-04' ? workspace : undefined), environments: envs };
  ctx = {
    sessions: { get: () => undefined },
    webRuntime: { trustedHosts: [] },
    logger: { warn() {} },
    get: (name) => (name === 'workspaceRegistry' ? registry : undefined),
  };
  const handler = createHandler(ctx);
  server = http.createServer((req, res) => { handler(req, res).catch(() => { res.writeHead(500); res.end(); }); });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  port = server.address().port;
});

after(() => {
  try { server.close(); } catch {}
  try { rmSync(root, { recursive: true, force: true }); } catch {}
});

async function call(method, payload = {}) {
  const res = await fetch(`http://127.0.0.1:${port}/shinki-git/api`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ sessionId: 's-04', method, ...payload }),
  });
  return { status: res.status, body: await res.json() };
}

test('resolveSessionCwd: 0.4 environment resources (ordered, primary first)', async () => {
  const r = await resolveSessionCwd(ctx, 's-04');
  assert.equal(r.reason, 'ok');
  assert.equal(r.source, 'workspace');
  assert.equal(r.cwd, primary);
  assert.deepEqual(r.dirs, [
    { path: primary, primary: true },
    { path: extra, primary: false },
  ]);
});

test('init: workspaceDirs + workspaceRepos include primary repo and extra-directory repo', async () => {
  const { status, body } = await call('init');
  assert.equal(status, 200);
  assert.equal(body.ok, true);
  assert.equal(body.value.isRepo, true);
  assert.deepEqual(body.value.workspaceDirs.map((d) => [d.path, d.primary]), [[primary, true], [extra, false]]);
  const repos = body.value.workspaceRepos;
  assert.ok(Array.isArray(repos));
  const samePath = (a, b) => realpathSync(a) === realpathSync(b);
  assert.ok(repos.some((x) => x.resourceIndex === 0 && x.primary === true && samePath(x.root, primary)));
  assert.ok(repos.some((x) => x.resourceIndex === 1 && x.primary === false && samePath(x.root, path.join(extra, 'extra-repo'))));
  assert.ok(repos.every((x) => typeof x.key === 'string' && x.key.length > 0 && samePath(x.key, x.root)));
});

test('absolute repoPath accepted only inside a workspace resource; outside rejected', async () => {
  const ok = await call('branches', { repoPath: path.join(extra, 'extra-repo') });
  assert.equal(ok.status, 200);
  assert.equal(ok.body.ok, true);
  assert.equal(ok.body.value.current, 'main');
  const bad = await call('branches', { repoPath: path.join(outside) });
  assert.equal(bad.status, 400);
});
