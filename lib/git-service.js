/**
 * Git data assembly for the host half: repository/branch/commit history
 * payloads for the sidebar Git graph. All commands are spawned per request
 * against the session's working directory (repo root resolved by git
 * itself), no library, no state.
 */
import { existsSync, readFileSync, realpathSync, promises as fsp } from 'node:fs';
import path from 'node:path';
import { runGit } from './git-runner.js';

/** One git failure (stderr text as the message). */
export class GitCommandError extends Error {
  /**
   * @param {string} message
   * @param {string} [code]
   * @param {string} [command]
   */
  constructor(message, code = 'git-error', command = '') {
    super(message);
    this.name = 'GitCommandError';
    this.code = code;
    this.command = command;
  }
}

/** git missing or not runnable. */
export const E_GIT_MISSING = 'git-missing';
/** Directory is not inside a git work tree. */
export const E_NOT_A_REPO = 'not-a-repo';
/** Per-command timeout. */
export const E_TIMEOUT = 'timeout';
/** Bad request payload. */
export const E_BAD_REQUEST = 'bad-request';

/** Network commands (push/pull/fetch) may take far longer than local ones. */
const NET_TIMEOUT_MS = 120_000;

/** Default subdirectory-repo scan depth (workspace-not-a-repo fallback). */
export const DEFAULT_SCAN_DEPTH = 3;
/** Hard cap on directories visited during a sub-repo scan. */
const MAX_SCAN_DIRS = 3000;
/** Hard cap on sub-repos returned to the client (client paginates). */
const MAX_SUBREPOS = 200;

/** Env for network git commands.
 *
 *  **Terminal prompting is forbidden** (2026-09-22 freeze fix): the previous
 *  version set `GIT_TERMINAL_PROMPT=1` and `GIT_ASKPASS=''` on the assumption
 *  that git writes credential prompts to stderr and reads the answer from
 *  stdin. On Linux that is false — git opens `/dev/tty` and blocks on it, so
 *  the prompt went to whatever terminal dsh web inherited and the push hung
 *  the console (measured: stderr empty, prompt on the pty). Credentials now
 *  flow exclusively through the `GIT_ASKPASS` bridge supplied by the caller
 *  (`askpassEnv` in routes.js); if that is absent git fails fast instead of
 *  prompting. SSH stays non-interactive (BatchMode) for the same reason. */
function netEnv(env = {}) {
  const askpass = env.GIT_ASKPASS ?? '';
  return {
    ...env,
    GIT_TERMINAL_PROMPT: '0',
    GIT_SSH_COMMAND: env.GIT_SSH_COMMAND ?? 'ssh -o BatchMode=yes',
    SSH_ASKPASS_REQUIRE: 'never',
    GIT_ASKPASS: askpass,
  };
}

/** Whether a credential helper is configured (any scope), for UI hints. */
async function credentialHelperNames(cwd) {
  const r = await runGit(cwd, ['config', '--get-all', 'credential.helper']);
  if (r.exitCode !== 0) return [];
  return r.stdout.split('\n').map((s) => s.trim()).filter((s) => s !== '');
}

/** Read a remote's URL (`git remote get-url <remote>`); '' when unknown. */
async function remoteUrl(cwd, remote) {
  if (typeof remote !== 'string' || remote === '') return '';
  const r = await runGit(cwd, ['remote', 'get-url', remote]);
  return r.exitCode === 0 ? r.stdout.trim() : '';
}

/** Parse `scheme://[user@]host[:port]/path` into credential fields. */
function parseRemoteUrl(url) {
  const text = String(url ?? '').trim();
  const m = /^([a-zA-Z][a-zA-Z0-9+.-]*):\/\/(?:([^/@]*)(?::[^/@]*)?@)?([^/]+)(\/.*)?$/.exec(text);
  if (!m) return null;
  const protocol = m[1].toLowerCase();
  const user = m[2] ? decodeURIComponent(m[2]) : '';
  const host = m[3];
  const pathPart = m[4] ? m[4].replace(/^\/+/, '').replace(/\.git$/, '') : '';
  return { protocol, host, username: user, path: pathPart };
}

/** Build the `git credential` description (blank-line terminated). */
function credentialInput({ protocol, host, username, password }) {
  const lines = [`protocol=${protocol}`, `host=${host}`];
  if (username) lines.push(`username=${username}`);
  if (password !== undefined && password !== null) lines.push(`password=${password}`);
  return lines.join('\n') + '\n\n';
}

/** `git credential reject` — drop a stored credential that just failed, so the
 *  next attempt prompts afresh instead of replaying a bad password. Never throws.
 *  (Storing is git's own job: on success it calls `credential approve` itself,
 *  which is why a configured helper is all that is needed to stop re-prompting.) */
async function credentialReject(cwd, cred) {
  const input = credentialInput({ ...cred, password: undefined });
  const r = await runGit(cwd, ['credential', 'reject'], { input, timeoutMs: 10_000 });
  return r.exitCode === 0;
}

/** Map common auth failures in git stderr to a friendly message. */
function authErrorOf(stderr, command) {
  const s = String(stderr);
  if (/terminal prompts disabled/i.test(s)) {
    // https credential needed but the askpass bridge was unavailable.
    return new GitCommandError('认证失败：需要账号/密码，但网页认证通道不可用（请重开同步对话框重试；若持续失败请查看 dsh 日志）', 'git-auth', command);
  }
  if (/authentication failed|could not read (username|password)|401|403/i.test(s)) {
    return new GitCommandError('认证失败：请检查远程地址与账号密码（或使用 SSH key），必要时清除凭据缓存后重试', 'git-auth', command);
  }
  if (/permission denied \(publickey\)|no such identity|ssh.*denied/i.test(s)) {
    return new GitCommandError('SSH 认证失败：未找到可用密钥（BatchMode 已禁用交互输入）。请先在系统 SSH agent 中加载密钥或配置免密登录', 'git-auth', command);
  }
  return null;
}

/** Assert a command's exit code is 0, else raise GitCommandError. */
function assertOk(result, code = 'git-error', command = '') {
  if (result.exitCode === 0) return result;
  if (result.exitCode === 127) throw new GitCommandError(result.stderr.trim() || 'git 不可用', E_GIT_MISSING, command);
  if (result.exitCode === 124) throw new GitCommandError('git 命令超时', E_TIMEOUT, command);
  const auth = authErrorOf(result.stderr, command);
  if (auth) throw auth;
  throw new GitCommandError(result.stderr.trim() || `git 退出码 ${result.exitCode}`, code, command);
}

/** Reject non-plain relative repo paths coming from the client (used as git
 *  args). Git status paths are '/'-separated and may contain spaces; '..'
 *  segments would escape the repo. */
export function validateRelPath(p) {
  if (typeof p !== 'string' || p === '') return false;
  if (p.includes('\u0000') || p.includes('\\')) return false;
  const segs = p.split('/');
  return !segs.some((s) => s === '' || s === '.' || s === '..');
}

/** A remote name: short, no '/', no leading '-' (would parse as an option),
 *  no whitespace. Remote names come from `git remote` and are then re-checked
 *  against the authoritative list before use. */
export function isValidRemoteName(name) {
  return typeof name === 'string'
    && name.length > 0 && name.length <= 64
    && !name.startsWith('-') && !name.includes('\u0000')
    && !name.includes(' ') && !name.includes('/') && !name.includes('\\');
}

/** A branch refspec argument for push/pull/fetch: forbids anything that
 *  could be read as an option or escape the ref namespace ('..', ':', '@{').
 *  Slashes are allowed (feature/x, origin/x). */
export function isValidBranchArg(name) {
  return typeof name === 'string'
    && name.length > 0 && name.length <= 255
    && !name.startsWith('-') && !name.includes('\u0000')
    && !name.includes(' ') && !name.includes('\\')
    && !name.includes('..') && !name.includes('@') && !name.includes(':')
    && !name.includes('~') && !name.includes('^') && !name.includes('?')
    && !name.includes('*') && !name.includes('[') && !name.includes(']')
    && !name.startsWith('/') && !name.endsWith('/') && !name.endsWith('.')
    && name !== '.' && name !== '..';
}

/**
 * Build the argv for `git tag` (pure — unit-tested without a repository).
 *
 * Options:
 *   - lightweight: `tag --no-sign <name> [<target>]`
 *   - annotated:   `tag -a -m <message> <name> [<target>]`
 *   - signed:      `tag -s -m <message> <name> [<target>]` (a signed tag is
 *     always annotated; needs a configured GPG key)
 *
 * Two deliberate safety rules:
 *   1. An annotated/signed tag **without a message is rejected** — invoking
 *      `git tag -a` without `-m` makes git open an editor, which in a
 *      GUI-less host would block until the command timeout (the same class of
 *      hang as the v0.8.0 terminal-freeze bug).
 *   2. Lightweight tags pass `--no-sign` so a `tag.gpgSign=true` in the user's
 *      config cannot silently turn a plain tag into a signing attempt.
 */
export function tagCreateArgs({ tag, target = '', message = '', annotate = false, sign = false } = {}) {
  if (!isValidBranchArg(tag)) throw new GitCommandError('非法标签名', E_BAD_REQUEST);
  if (target !== '' && !/^[0-9a-fA-F]{4,40}$/.test(target)) {
    throw new GitCommandError('非法目标提交', E_BAD_REQUEST);
  }
  const signed = sign === true;
  const annotated = signed || annotate === true;
  const msg = typeof message === 'string' ? message.trim() : '';
  if (annotated && msg === '') {
    throw new GitCommandError('带注释（或签名）的 TAG 必须填写注释消息', E_BAD_REQUEST);
  }
  const args = ['tag'];
  if (signed) args.push('-s');
  else if (annotated) args.push('-a');
  else args.push('--no-sign');
  if (annotated) args.push('-m', msg);
  args.push(tag);
  if (target !== '') args.push(target);
  return args;
}

/** An existing absolute directory (real path), or null. */
function existingDir(value) {
  if (typeof value !== 'string' || value === '' || !path.isAbsolute(value)) return null;
  if (!existsSync(value)) return null;
  try { return realpathSync(value); } catch { return null; }
}

/**
 * Resolve a session's working directory, HOST-side. Sources, in order of trust:
 *
 *  1. `ctx.sessions` — live sessions, but that store is an in-memory map of the
 *     sessions currently OPEN in this instance (`get(id)` is a Map lookup), so a
 *     workspace whose session is not attached yet resolves to nothing;
 *  2. `sessionQuery.listSessions()` — persisted session headers on disk, which
 *     cover any session regardless of open state;
 *  3. `workspaceRegistry.list()` — the workspace ledger, mapping a session id to
 *     its workspace path;
 *  4. a client-supplied `cwd` HINT (better-sidebar puts `{sessionId, cwd}` in the
 *     tab scope), accepted only when it real-paths to a directory that is itself
 *     a workspace path in that same ledger — the same membership check
 *     dsh-better-sidebar's own host applies to its scoped git/fs calls.
 *
 * 2/3/4 read the ledger through `ctx.get(...)` (allowed without an `inject`
 * declaration) so a profile without those services still degrades to the
 * pre-existing behaviour instead of failing to mount. 4 fails closed: with no
 * ledger to validate against, a client path is ignored, so the browser can never
 * point git at an arbitrary directory.
 */
/** DSH 0.4 Workspace → 环境目录列表（有序，第一项为主目录）；兼容 0.3 的 workspace.path。 */
function workspaceEnvironmentDirs(registry, workspace) {
  try {
    const envs = registry && registry.environments;
    const envId = workspace && workspace.defaultEnvironmentId;
    if (envs && envId !== undefined && envId !== null) {
      let env = null;
      try { if (typeof envs.get === 'function') env = envs.get(envId); } catch { env = null; }
      if ((!env || !Array.isArray(env.resources)) && typeof envs.require === 'function') {
        try { env = envs.require(envId); } catch { env = null; }
      }
      const resources = Array.isArray(env && env.resources) ? env.resources : [];
      const dirs = [];
      for (let i = 0; i < resources.length; i += 1) {
        const r = resources[i];
        if (!r || r.kind !== 'dir') continue;
        const dir = existingDir(r.path);
        if (dir === null || dirs.some((d) => d.path === dir)) continue;
        dirs.push({ path: dir, primary: i === 0 });
      }
      if (dirs.length > 0) {
        if (!dirs.some((d) => d.primary)) dirs[0].primary = true;
        return dirs;
      }
    }
  } catch { /* fall through to legacy ledger */ }
  const legacy = existingDir(workspace && workspace.path);
  return legacy === null ? [] : [{ path: legacy, primary: true }];
}

/** Find a session's Workspace: 0.4 resolveBySession, else 0.3 ledger scan. */
function workspaceOfSession(registry, sessionId) {
  try {
    if (registry && typeof registry.resolveBySession === 'function') {
      const ws = registry.resolveBySession(sessionId);
      if (ws) return ws;
    }
  } catch { /* fall through */ }
  try {
    const list = typeof registry?.list === 'function' ? registry.list() : null;
    if (Array.isArray(list)) return list.find((w) => Array.isArray(w?.sessionIds) && w.sessionIds.includes(sessionId)) ?? null;
  } catch { /* ignore */ }
  return null;
}

async function resolveCwd(ctx, sessionId, clientCwd) {
  /** Set when a session was found but its directory is unusable (renamed/deleted). */
  let knownButMissing = null;
  const rememberRaw = (value) => {
    if (typeof value === 'string' && value !== '') knownButMissing = value;
  };

  const registry = ctx.get?.('workspaceRegistry');
  let workspaces = null;
  if (typeof registry?.list === 'function') {
    try { workspaces = registry.list() ?? []; } catch { workspaces = null; }
  }
  const ws = workspaceOfSession(registry, sessionId);
  const envDirs = ws ? workspaceEnvironmentDirs(registry, ws) : [];
  const ok = (cwd, source) => ({
    cwd, reason: 'ok', source,
    dirs: envDirs.length > 0 ? envDirs.map((d) => ({ path: d.path, primary: d.primary === true })) : [{ path: cwd, primary: true }],
  });

  const liveRaw = ctx.sessions?.get?.(sessionId)?.header?.cwd;
  const live = existingDir(liveRaw);
  if (live !== null) return ok(live, 'live');
  rememberRaw(liveRaw);

  const query = ctx.get?.('sessionQuery');
  if (typeof query?.listSessions === 'function') {
    try {
      const records = await query.listSessions();
      const record = (records ?? []).find((r) => (r?.header?.id ?? r?.id) === sessionId);
      const raw = record?.header?.cwd ?? record?.cwd;
      const persisted = existingDir(raw);
      if (persisted !== null) return ok(persisted, 'persisted');
      rememberRaw(raw);
    } catch { /* fall through to the workspace ledger */ }
  }

  // DSH 0.4: session → workspace → default environment → ordered resource directories.
  if (envDirs.length > 0) {
    const primary = envDirs.find((d) => d.primary) ?? envDirs[0];
    return ok(primary.path, 'workspace');
  }

  if (workspaces !== null) {
    for (const workspace of workspaces) {
      if (Array.isArray(workspace?.sessionIds) && workspace.sessionIds.includes(sessionId)) {
        const fromWorkspace = existingDir(workspace.path);
        if (fromWorkspace !== null) return ok(fromWorkspace, 'workspace');
      }
    }
    const hint = existingDir(clientCwd);
    if (hint !== null) {
      for (const workspace of workspaces) {
        const dirs = workspaceEnvironmentDirs(registry, workspace).map((d) => d.path);
        if (dirs.includes(hint)) return ok(hint, 'client');
      }
    }
  }

  if (knownButMissing !== null) return { cwd: null, reason: 'workspace-missing', detail: knownButMissing };
  return { cwd: null, reason: 'session-unknown' };
}

/** Cache size cap; a session's cwd never changes, so entries are stable. */
const CWD_CACHE_MAX = 200;
/** Misses are re-checked after this delay (a session may be created later). */
const CWD_MISS_TTL_MS = 5_000;
/** `${sessionId}\0${clientCwd}` -> { result, at } */
const cwdCache = new Map();

/** Drop the resolved-cwd cache (test hook). */
export function resetSessionCwdCache() { cwdCache.clear(); }

/**
 * Resolve a session's working directory, reporting WHY it failed so the route
 * layer can pick a precise error code (a missing workspace must not be reported
 * as an unknown session). The client never supplies an arbitrary path: see
 * source 4 above for the only client-influenced branch.
 * @returns {Promise<{cwd: string | null, reason: 'ok' | 'workspace-missing' | 'session-unknown', source?: string, detail?: string}>}
 */
export async function resolveSessionCwd(ctx, sessionId, clientCwd = '') {
  if (typeof sessionId !== 'string' || sessionId === '') return { cwd: null, reason: 'session-unknown' };
  const key = `${sessionId}\u0000${typeof clientCwd === 'string' ? clientCwd : ''}`;
  const cached = cwdCache.get(key);
  if (cached !== undefined) {
    if (cached.result.cwd !== null || Date.now() - cached.at < CWD_MISS_TTL_MS) return cached.result;
    cwdCache.delete(key);
  }
  const result = await resolveCwd(ctx, sessionId, clientCwd);
  if (cwdCache.size >= CWD_CACHE_MAX) cwdCache.clear();
  cwdCache.set(key, { result, at: Date.now() });
  return result;
}

/** The resolved session working directory, or null (thin wrapper). */
export async function sessionCwd(ctx, sessionId, clientCwd = '') {
  return (await resolveSessionCwd(ctx, sessionId, clientCwd)).cwd;
}

/** The workspace's path relative to the repo root, '/' separated ('' when
 *  the workspace IS the repo root). Used by the client to hide unrelated repo
 *  changes when the session workspace is a subdirectory of a git repository. */
export function subdirOf(root, cwd) {
  if (typeof root !== 'string' || root === '' || typeof cwd !== 'string' || cwd === '') return '';
  const rel = path.relative(root, cwd);
  if (rel === '' || path.isAbsolute(rel)) return '';
  // cwd 在 root **之外**时，path.relative 在 POSIX 上给出的是 '../other' 这类
  // 以 '..' 开头的相对路径（Windows 上不同驱动器会走上面的 isAbsolute 分支）。
  // 不拦掉的话，"工作区不在仓库内"会被表达成一个越界相对路径。两端语义在此统一。
  const segments = rel.split(path.sep);
  if (segments[0] === '..') return '';
  return segments.join('/');
}

/** One parsed `git log --parents` row. */
function parseGraphRow(line) {
  const [hash, parentsRaw, subject, author, date, refs = ''] = line.split('\x1f');
  return {
    oid: hash,
    parents: parentsRaw ? parentsRaw.split(' ') : [],
    subject,
    author,
    date,
    refs, // raw %D decorations, e.g. 'HEAD -> main, origin/main, tag: v1'
  };
}

/**
 * Create the git service bound to a host context.
 * @param {{logger?: {warn?: (...a:any[])=>void}}} ctx
 */
export function createGitService(ctx) {
  const log = (...a) => ctx.logger?.warn?.(...a);

  /** Repo root for a cwd. Returns null when the directory is not inside a
   *  git work tree; throws GitCommandError(E_GIT_MISSING / E_TIMEOUT) when
   *  git itself is unavailable — those must NOT be reported as "not a repo". */
  async function repoRootOf(cwd) {
    const r = await runGit(cwd, ['rev-parse', '--show-toplevel']);
    if (r.exitCode === 0) return r.stdout.trim();
    if (r.exitCode === 127) throw new GitCommandError(r.stderr.trim() || 'git 不可用', E_GIT_MISSING, 'rev-parse --show-toplevel');
    if (r.exitCode === 124) throw new GitCommandError('git 命令超时', E_TIMEOUT, 'rev-parse --show-toplevel');
    // 128 with "not a git repository" (or any other failure) = not a repo.
    return null;
  }

  /** The directory to run path-taking git commands from: the repo root, so a
   *  repo-root-relative pathspec (as `git status --porcelain` reports and as
   *  the client sends) resolves correctly even when the session cwd is a
   *  subdirectory of the repo. Falls back to cwd when not a repo. */
  async function repoDirOf(cwd) {
    const root = await repoRootOf(cwd);
    return root ?? cwd;
  }

  /** Current branch name via `git symbolic-ref --short -q HEAD`. Unlike
   *  `rev-parse --abbrev-ref HEAD`, this works on an unborn HEAD (fresh repo
   *  with no commits yet): the symref still points at refs/heads/<name>.
   *  Returns '' when HEAD is detached or not a branch. */
  async function unbornBranchName(cwd) {
    const r = await runGit(cwd, ['symbolic-ref', '--short', '-q', 'HEAD']);
    return r.exitCode === 0 ? r.stdout.trim() : '';
  }

  /** Basic repo identity: isRepo / root / current branch / short HEAD, plus
   *  the workspace's subdirectory relative to the repo root. */
  async function init(cwd) {
    const root = await repoRootOf(cwd);
    if (root === null) return { isRepo: false, root: null, branch: '', head: '', subdir: '' };
    const branchResult = await runGit(cwd, ['rev-parse', '--abbrev-ref', 'HEAD']);
    const headResult = await runGit(cwd, ['rev-parse', '--short', 'HEAD']);
    const branch = branchResult.exitCode === 0 ? branchResult.stdout.trim() : await unbornBranchName(cwd);
    const head = headResult.exitCode === 0 ? headResult.stdout.trim() : '';
    return { isRepo: true, root, branch, head, subdir: subdirOf(root, cwd) };
  }

  /** Concurrent-map a list with a fixed worker count (for the sub-repo
   *  scan, where each item runs a few git probes). */
  async function mapLimit(items, limit, fn) {
    const out = new Array(items.length);
    let next = 0;
    const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (next < items.length) {
        const i = next++;
        out[i] = await fn(items[i]);
      }
    });
    await Promise.all(workers);
    return out;
  }

  /** Breadth-first scan for directories under `cwd` that hold a git work
   *  tree (each has a `.git` entry), up to `depth` levels deep. Returns
   *  [{path, root}] with `path` relative to the workspace ('/' separated,
   *  as the client displays it). Skips hidden dirs, node_modules and .git
   *  itself so a repo's internals or dependency trees are never swept. A
   *  directory that IS a repo is still descended into (nested repos and
   *  submodules are legal), but the whole scan is bounded by maxDirs and
   *  MAX_SUBREPOS. */
  async function findRepoDirs(cwd, depth = DEFAULT_SCAN_DEPTH, maxDirs = MAX_SCAN_DIRS) {
    const found = [];
    const seen = new Set();
    const queue = [{ dir: cwd, rel: '', level: 0 }];
    let visited = 0;
    while (queue.length > 0 && found.length < MAX_SUBREPOS) {
      const { dir, rel, level } = queue.shift();
      if (visited++ > maxDirs) break;
      let key;
      try { key = realpathSync(dir); } catch { key = dir; }
      if (seen.has(key)) continue;
      seen.add(key);
      let entries;
      try { entries = await fsp.readdir(dir, { withFileTypes: true }); } catch { continue; }
      const descend = [];
      for (const e of entries) {
        if (!e.isDirectory()) continue;
        const name = e.name;
        if (name === '.git' || name.startsWith('.') || name === 'node_modules') continue;
        const abs = path.join(dir, name);
        const childRel = rel === '' ? name : `${rel}/${name}`;
        // Probe & descend while the child's level stays within `depth`
        // (level 1 = direct child, so depth 3 probes three levels of
        // subdirectories). A dir at exactly `depth` is scanned as a repo
        // candidate but its own children are not.
        if (level < depth) {
          let hasGit = false;
          try { hasGit = existsSync(path.join(abs, '.git')); } catch { hasGit = false; }
          if (hasGit) {
            found.push({ path: childRel, root: abs });
            if (found.length >= MAX_SUBREPOS) break;
          }
          descend.push({ dir: abs, rel: childRel, level: level + 1 });
        }
      }
      queue.push(...descend);
    }
    return found;
  }

  /** Discover git repositories in the workspace subdirectories — used only
   *  when the workspace itself is NOT a git repo. Each result carries the
   *  workspace-relative `path` (for display), the absolute `root`, and the
   *  repo's `branch` / `head` / `subdir` (for a compact list preview; a
   *  broken `.git` is skipped — only verified repos are reported). */
  async function scanSubRepos(cwd, options = {}) {
    const { depth = DEFAULT_SCAN_DEPTH, maxDirs = MAX_SCAN_DIRS } = options;
    const dirs = await findRepoDirs(cwd, depth, maxDirs);
    return mapLimit(dirs, 8, async ({ path: rel, root }) => {
      try {
        const id = await init(root);
        if (!id.isRepo) return null; // .git present but not a valid work tree
        return { path: rel, root, branch: id.branch, head: id.head, subdir: id.subdir };
      } catch {
        return null;
      }
    }).then((list) => list.filter(Boolean));
  }

  /**
   * DSH 0.4: scan every directory resource of the workspace (ordered; primary first).
   * Each item keeps its resourceIndex / resourcePath / primary so the UI can draw the
   * hierarchy and mark the main-workspace repo differently from extra-directory repos.
   */
  async function scanWorkspaceRepos(dirs, options = {}) {
    const list = Array.isArray(dirs) ? dirs : [];
    const out = [];
    const seen = new Set();
    const maxDirs = Number.isFinite(options.maxDirs) ? options.maxDirs : MAX_SCAN_DIRS;
    const perRoot = Math.max(1, Math.floor(maxDirs / Math.max(1, list.length)));
    for (let i = 0; i < list.length; i += 1) {
      const d = list[i];
      if (!d || typeof d.path !== 'string') continue;
      const meta = { resourceIndex: i, resourcePath: d.path, primary: d.primary === true };
      try {
        const own = await init(d.path);
        if (own.isRepo) {
          const key = own.root;
          if (key && !seen.has(key)) {
            seen.add(key);
            out.push({ ...own, ...meta, path: '', kind: 'root', key });
          }
        }
      } catch { /* ignore one resource */ }
      let subs = [];
      try { subs = await scanSubRepos(d.path, { ...options, maxDirs: perRoot }); } catch { subs = []; }
      for (const sub of subs) {
        const key = sub.root;
        if (!key || seen.has(key)) continue;
        seen.add(key);
        out.push({ ...sub, ...meta, kind: 'nested', key });
      }
    }
    return out;
  }

  /** Local branches (with upstream + HEAD marker) and remote branches. */
  async function branches(cwd) {
    const format = ['--format=%(refname:short)%00%(upstream:short)%00%(HEAD)%00%(objectname)'];
    const localResult = await runGit(cwd, ['for-each-ref', 'refs/heads', ...format]);
    const remoteResult = await runGit(cwd, ['for-each-ref', 'refs/remotes', '--format=%(refname:short)%00%(objectname)']);
    assertOk(localResult, 'git-error', 'for-each-ref refs/heads');
    const local = [];
    for (const line of localResult.stdout.split(/\r?\n/)) {
      if (!line) continue;
      const [name, upstream = '', head = '', oid = ''] = line.split('\x00');
      if (!name) continue;
      local.push({ name, upstream: upstream || '', isHead: head === '*', oid });
    }
    const remote = [];
    for (const line of remoteResult.stdout.split(/\r?\n/)) {
      if (!line) continue;
      const [name, oid = ''] = line.split('\x00');
      if (!name) continue;
      remote.push({ name, oid });
    }
    const upstreamOf = {};
    for (const b of local) if (b.upstream) upstreamOf[b.name] = b.upstream;
    let current = local.find((b) => b.isHead)?.name ?? '';
    // Unborn HEAD (fresh repo with no commits): for-each-ref lists no
    // branches, so `current` would be ''. Fall back to symbolic-ref and add
    // the unborn branch to the list (isHead, empty oid) so a branch created
    // on a blank repo is actually visible in the branch tree and `current`
    // drives the graph revs correctly.
    if (current === '') {
      const unborn = await unbornBranchName(cwd);
      if (unborn && !local.some((b) => b.name === unborn)) {
        local.unshift({ name: unborn, upstream: '', isHead: true, oid: '' });
        current = unborn;
      }
    }
    return { current, local, remote, upstreamOf };
  }

  /**
   * Topo-ordered commit graph rows.
   * @param {string} cwd
   * @param {{revs?: string[], all?: boolean, skip?: number, limit?: number, signal?: AbortSignal}} [options]
   */
  async function graph(cwd, options = {}) {
    const { revs = [], all = false, skip = 0, limit = 100, signal } = options;
    if (!Number.isInteger(limit) || limit <= 0 || limit > 1000) throw new GitCommandError('limit 需为 1..1000', E_BAD_REQUEST);
    if (!Number.isInteger(skip) || skip < 0) throw new GitCommandError('skip 需为非负整数', E_BAD_REQUEST);
    // Whitelist every rev against the current refs (injection guard): only
    // HEAD, the current branch, its upstream, and existing branch names.
    let selected;
    if (all) {
      selected = ['--all'];
    } else {
      const { current, local, remote, upstreamOf } = await branches(cwd);
      const allowed = new Set(['HEAD', current, upstreamOf[current] ?? '']);
      for (const b of local) allowed.add(b.name);
      for (const b of remote) allowed.add(b.name);
      allowed.delete('');
      const requested = revs.length > 0 ? revs : ['HEAD'];
      for (const r of requested) {
        if (typeof r !== 'string' || !allowed.has(r)) throw new GitCommandError(`不允许的 rev：${String(r)}`, E_BAD_REQUEST);
      }
      selected = [...requested];
    }
    const args = [
      '-c', 'core.quotepath=false',
      '-c', 'log.showSignature=false',
      'log', '--parents', '--date=iso-strict',
      '--format=%H%x1f%P%x1f%s%x1f%an%x1f%ai%x1f%D',
      ...selected,
      `--skip=${skip}`,
      `-n${limit}`,
    ];
    const result = await runGit(cwd, args, { signal });
    if (result.exitCode === 128 && /not a git repository/i.test(result.stderr)) {
      throw new GitCommandError(result.stderr.trim(), E_NOT_A_REPO, args.join(' '));
    }
    // Unborn HEAD (fresh repo with no commits yet): `git log` cannot resolve
    // the current branch (e.g. "ambiguous argument 'HEAD': unknown revision"
    // or "ambiguous argument 'dev': unknown revision"). Report an empty graph
    // so the client renders "no commits" instead of failing. (`git log --all`
    // already exits 0 with empty output on such a repo.)
    if (result.exitCode === 128 && /unknown revision|does not have any commits|bad revision/i.test(result.stderr)) {
      return { rows: [], ended: true, revs: selected };
    }
    assertOk(result, 'git-error', args.join(' '));
    const rows = result.stdout.split(/\r?\n/).filter(Boolean).map(parseGraphRow);
    return { rows, ended: rows.length < limit, revs: selected };
  }

  /**
   * One commit's detail: metadata + file change stats + full diff text.
   * @param {string} cwd
   * @param {string} hash
   * @param {{signal?: AbortSignal}} [options]
   */
  async function commit(cwd, hash, options = {}) {
    const { signal } = options;
    if (typeof hash !== 'string' || !/^[0-9a-fA-F]{4,40}$/.test(hash)) {
      throw new GitCommandError('非法 hash', E_BAD_REQUEST);
    }
    const metaArgs = [
      '-c', 'core.quotepath=false',
      'show', '-s',
      '--format=%H%x1f%P%x1f%an%x1f%ae%x1f%ai%x1f%cn%x1f%ci%x1f%s%x1f%B',
      hash,
    ];
    const metaResult = await runGit(cwd, metaArgs, { signal });
    if (metaResult.exitCode === 128 && /bad object|unknown revision/i.test(metaResult.stderr)) {
      throw new GitCommandError(metaResult.stderr.trim(), E_BAD_REQUEST, metaArgs.join(' '));
    }
    assertOk(metaResult, 'git-error', metaArgs.join(' '));
    const parts = metaResult.stdout.split('\x1f');
    const [H, P, an, ae, ai, cn, ci, s, ...bodyParts] = parts;
    const isMerge = typeof P === 'string' && P.split(' ').filter(Boolean).length > 1;

    // File stats + diff text: two passes. `--numstat --format=` yields the
    // stat table but SUPPRESSES the patch; `-p --format=` yields the pure
    // patch. (git show --numstat without --format= also omits the patch.)
    const mergeFlags = isMerge ? ['-m', '--first-parent'] : [];
    const statResult = await runGit(cwd, ['-c', 'core.quotepath=false', 'show', ...mergeFlags, '--numstat', '--format=', hash], { signal });
    assertOk(statResult, 'git-error', 'show --numstat');
    const diffResult = await runGit(cwd, ['-c', 'core.quotepath=false', 'show', ...mergeFlags, '-p', '--format=', hash], { signal });
    assertOk(diffResult, 'git-error', 'show -p');
    const stat = [];
    for (const line of statResult.stdout.split(/\r?\n/)) {
      const m = /^([0-9-]+)\t([0-9-]+)\t(.+)$/.exec(line);
      if (m) {
        stat.push({ path: m[3], add: m[1] === '-' ? 0 : Number(m[1]), del: m[2] === '-' ? 0 : Number(m[2]) });
      }
    }
    const diffText = diffResult.stdout;
    return {
      hash: H,
      parents: (P ?? '').split(' ').filter(Boolean),
      isMerge,
      subject: s ?? '',
      body: (bodyParts.join('\x1f') ?? '').trimEnd(),
      author: { name: an ?? '', email: ae ?? '', date: ai ?? '' },
      committer: { name: cn ?? '', date: ci ?? '' },
      stat,
      diffText,
    };
  }

  /**
   * Working-tree status: porcelain entries [{path, xy}] (index/worktree
   * letters, e.g. 'M ', ' M', 'A ', '??'). `-uall` expands untracked
   * directories into every untracked file inside them (porcelain default
   * would collapse a whole new directory to `?? dir/`, hiding its files).
   * NUL-delimited parsing avoids the quoting porcelain applies to unusual
   * paths.
   */
  async function status(cwd) {
    const r = await runGit(cwd, ['-c', 'core.quotepath=false', 'status', '--porcelain=v1', '-z', '-uall']);
    if (r.exitCode === 128 && /not a git repository/i.test(r.stderr)) {
      throw new GitCommandError(r.stderr.trim(), E_NOT_A_REPO, 'status');
    }
    assertOk(r, 'git-error', 'status --porcelain');
    const entries = [];
    for (const part of r.stdout.split('\u0000')) {
      if (part.length < 3) continue;
      entries.push({ path: part.slice(3), xy: part.slice(0, 2) });
    }
    return { entries };
  }

  /** Absolute OS path of a repo-root-relative worktree entry (read-only).
   *  Status/diff paths are repo-root-relative even when the session cwd is a
   *  repo subdirectory or a sub-repo (`subRepoDir` in routes); join them under
   *  the repo root so the client can hand the path to the host's unified
   *  file-open funnel (ctx.workspaces.openPath → built-in file manager). */
  async function absPath(cwd, rel) {
    if (typeof rel !== 'string' || rel === '' || rel.includes(':') || !validateRelPath(rel)) {
      throw new GitCommandError('非法路径', E_BAD_REQUEST);
    }
    const root = await repoRootOf(cwd);
    if (root === null) throw new GitCommandError('非 Git 仓库', E_NOT_A_REPO, 'rev-parse --show-toplevel');
    return { abs: path.join(root, rel) };
  }

  /** Diff text of the worktree (unstaged) or the index (staged), optionally
   *  limited to one path. Untracked files (`??`) are not in the index, so a
   *  plain `git diff` returns nothing for them — use
   *  `git diff --no-index /dev/null <path>` to render the full "new file"
   *  diff instead. */
  async function diff(cwd, path, staged, untracked) {
    if (path !== undefined && !validateRelPath(path)) throw new GitCommandError('非法路径', E_BAD_REQUEST);
    const dir = await repoDirOf(cwd);
    let args;
    if (untracked === true && path !== undefined) {
      args = ['-c', 'core.quotepath=false', 'diff', '--no-index', '--', '/dev/null', path];
    } else {
      args = [
        '-c', 'core.quotepath=false',
        'diff',
        ...(staged === true ? ['--cached'] : []),
        ...(path !== undefined ? ['--', path] : []),
      ];
    }
    const r = await runGit(dir, args);
    // `git diff --no-index` exits 1 when files differ (that IS the diff);
    // only treat it as a real error when it did not produce a diff.
    if (untracked === true && r.exitCode === 1 && r.stdout.length > 0) {
      return { diff: r.stdout };
    }
    assertOk(r, 'git-error', args.join(' '));
    return { diff: r.stdout };
  }

  /** Stage paths (all when path is undefined). */
  async function stage(cwd, path) {
    if (path !== undefined && !validateRelPath(path)) throw new GitCommandError('非法路径', E_BAD_REQUEST);
    const dir = await repoDirOf(cwd);
    const args = ['add', ...(path !== undefined ? ['--', path] : ['--all'])];
    const r = await runGit(dir, args);
    assertOk(r, 'git-error', args.join(' '));
    return { ok: true };
  }

  /** Unstage paths (all when path is undefined). */
  async function unstage(cwd, path) {
    if (path !== undefined && !validateRelPath(path)) throw new GitCommandError('非法路径', E_BAD_REQUEST);
    const dir = await repoDirOf(cwd);
    const args = ['reset', '--quiet', ...(path !== undefined ? ['--', path] : [])];
    const r = await runGit(dir, args);
    assertOk(r, 'git-error', args.join(' '));
    return { ok: true };
  }

  /** Discard the worktree changes of one path: `git checkout -- <path>` for
   *  tracked files (index untouched); untracked files are deleted via
   *  `git clean -f -- <path>`. Uses `-uall` so a file inside an untracked
   *  directory is recognized as untracked (without it the status shows only
   *  `?? dir/` and the file would wrongly go down the checkout path). */
  async function discard(cwd, path) {
    if (path === undefined || !validateRelPath(path)) throw new GitCommandError('非法路径', E_BAD_REQUEST);
    const dir = await repoDirOf(cwd);
    const st = await runGit(dir, ['-c', 'core.quotepath=false', 'status', '--porcelain=v1', '-z', '-uall']);
    assertOk(st, 'git-error', 'status --porcelain');
    const isUntracked = st.stdout.split('\u0000').some((p) => p.length >= 3 && p.slice(0, 2) === '??' && p.slice(3) === path);
    const args = isUntracked
      ? ['clean', '-f', '--', path]
      : ['checkout', '--quiet', '--', path];
    const r = await runGit(dir, args);
    assertOk(r, 'git-error', args.join(' '));
    return { ok: true };
  }

  /**
   * Commit the staged changes with a message (global identity untouched).
   *
   * `allowEmptyMessage: true` permits an empty/whitespace-only message. git aborts
   * such a commit by default ("Aborting commit due to empty commit message"), so
   * the flag maps to `--allow-empty-message` (available since git 1.6). The default
   * stays strict — the guard is there to stop accidental empty commits.
   */
  async function commitWithMessage(cwd, message, options = {}) {
    const allowEmpty = options.allowEmptyMessage === true;
    if (typeof message !== 'string') {
      throw new GitCommandError('提交消息不能为空', E_BAD_REQUEST);
    }
    if (message.trim() === '' && !allowEmpty) {
      throw new GitCommandError('提交消息不能为空（如需空说明，请勾选「允许空提交说明」）', E_BAD_REQUEST);
    }
    const args = ['commit', '-m', message];
    // Only needed for the empty case; git cleans `-m` text first, so a
    // whitespace-only message also counts as empty and needs the flag.
    if (message.trim() === '') args.push('--allow-empty-message');
    const r = await runGit(cwd, args);
    assertOk(r, 'git-error', args.join(' '));
    return { ok: true };
  }

  /** Configured remotes: [{name, url}] from `git remote -v` (deduped). */
  async function remotes(cwd) {
    const r = await runGit(cwd, ['remote', '-v']);
    assertOk(r, 'git-error', 'remote -v');
    const seen = new Set();
    const list = [];
    for (const line of r.stdout.split(/\r?\n/)) {
      const m = /^(\S+)\t(\S+)/.exec(line);
      if (!m) continue;
      const name = m[1];
      if (!seen.has(name)) { seen.add(name); list.push({ name, url: m[2] }); }
    }
    return { remotes: list };
  }

  /** Local tags, newest first:
   *  `[{name, oid, annotated, target, date, subject}]`.
   *  · lightweight → objecttype=commit, oid/target 都是该提交；
   *  · annotated   → objecttype=tag，oid 是 tag 对象，target 是它指向的提交
   *    （`%(*objectname)`），列表里就能看出「注释 TAG」与「轻量 TAG」。 */
  async function tags(cwd) {
    const format = '%(refname:short)%00%(objectname)%00%(objecttype)%00%(*objectname)%00%(creatordate:iso-strict)%00%(subject)';
    const r = await runGit(cwd, ['for-each-ref', 'refs/tags', `--format=${format}`]);
    assertOk(r, 'git-error', 'for-each-ref refs/tags');
    const list = [];
    for (const line of r.stdout.split(/\r?\n/)) {
      if (!line) continue;
      const [name, oid = '', type = '', peeled = '', date = '', subject = ''] = line.split('\x00');
      if (!name) continue;
      const annotated = type === 'tag';
      list.push({ name, oid, annotated, target: annotated ? peeled : oid, date, subject });
    }
    list.sort((a, b) => String(b.date).localeCompare(String(a.date)) || a.name.localeCompare(b.name));
    return { tags: list };
  }

  /** Assert a remote exists (authoritative list from `git remote`). */
  async function assertRemote(cwd, remote) {
    if (!isValidRemoteName(remote)) throw new GitCommandError('非法远程名', E_BAD_REQUEST);
    const { remotes: rs } = await remotes(cwd);
    if (!rs.some((r) => r.name === remote)) throw new GitCommandError(`远程不存在：${remote}`, E_BAD_REQUEST);
  }

  /** Local branch vs its upstream (or a remote branch): {ahead, behind}
   *  via `git rev-list --count --left-right`. Returns null when the branch
   *  has no upstream to compare against. */
  async function aheadBehind(cwd, branch, upstream) {
    if (!branch || !upstream) return null;
    const r = await runGit(cwd, ['rev-list', '--count', '--left-right', `${branch}...${upstream}`]);
    if (r.exitCode !== 0) return null;
    const m = /^(\d+)\s+(\d+)/.exec(r.stdout.trim());
    if (!m) return null;
    return { ahead: Number(m[1]), behind: Number(m[2]) };
  }

  /** Push a local branch or tag to a remote:
   *  `git push [-u] <remote> <branch>` / `git push <remote> tag <tag>`.
   *  Exactly one of branch/tag must be provided. */
  async function push(cwd, { remote, branch, tag, setUpstream = false }, options = {}) {
    await assertRemote(cwd, remote);
    const hasBranch = typeof branch === 'string' && branch !== '';
    const hasTag = typeof tag === 'string' && tag !== '';
    if (hasBranch === hasTag) throw new GitCommandError('push 需指定 branch 或 tag（二选一）', E_BAD_REQUEST);
    let args;
    let info = null;
    if (hasBranch) {
      if (!isValidBranchArg(branch)) throw new GitCommandError('非法分支名', E_BAD_REQUEST);
      const { local } = await branches(cwd);
      if (!local.some((b) => b.name === branch)) throw new GitCommandError(`本地分支不存在：${branch}`, E_BAD_REQUEST);
      // ahead/behind hint against the upstream if one is configured.
      const upstream = local.find((b) => b.name === branch)?.upstream ?? '';
      info = await aheadBehind(cwd, branch, upstream);
      args = ['push', ...(setUpstream === true ? ['-u'] : []), remote, branch];
    } else {
      if (!isValidBranchArg(tag)) throw new GitCommandError('非法标签名', E_BAD_REQUEST);
      const { tags: ts } = await tags(cwd);
      if (!ts.some((t) => t.name === tag)) throw new GitCommandError(`本地标签不存在：${tag}`, E_BAD_REQUEST);
      args = ['push', remote, 'tag', tag];
    }
    const r = await runGit(cwd, args, {
      timeoutMs: NET_TIMEOUT_MS,
      env: netEnv(options.env),
      onPrompt: options.onPrompt,
    });
    assertOk(r, 'git-error', args.join(' '));
    return { ok: true, info };
  }

  /** Pull = fetch + merge (branch, optionally --rebase); fetch-only branch;
   *  or fetch a specific tag.
   *  - branch: `git pull [--rebase] <remote> <branch>`; fetchOnly → `git fetch <remote> <branch>`
   *  - tag: always fetch only — `git fetch <remote> tag <tag>` (a tag pull
   *    never merges or checks out). branch and tag are mutually exclusive. */
  async function pull(cwd, { remote, branch, tag, fetchOnly = false, rebase = false }, options = {}) {
    await assertRemote(cwd, remote);
    const hasBranch = typeof branch === 'string' && branch !== '';
    const hasTag = typeof tag === 'string' && tag !== '';
    if (hasBranch && hasTag) throw new GitCommandError('pull 的 branch 与 tag 不能同时指定', E_BAD_REQUEST);
    let args;
    if (hasTag) {
      if (!isValidBranchArg(tag)) throw new GitCommandError('非法标签名', E_BAD_REQUEST);
      args = ['fetch', remote, 'tag', tag];
    } else {
      if (hasBranch && !isValidBranchArg(branch)) throw new GitCommandError('非法分支名', E_BAD_REQUEST);
      args = (fetchOnly === true ? ['fetch'] : ['pull']);
      if (rebase === true && fetchOnly !== true) args.push('--rebase');
      if (hasBranch) args.push(remote, branch);
      else args.push(remote);
    }
    const r = await runGit(cwd, args, {
      timeoutMs: NET_TIMEOUT_MS,
      env: netEnv(options.env),
      onPrompt: options.onPrompt,
    });
    assertOk(r, 'git-error', args.join(' '));
    return { ok: true };
  }

  /** Fetch every remote (`git fetch --all --prune`) — no merge, no checkout. */
  async function fetchAll(cwd, options = {}) {
    const args = ['fetch', '--all', '--prune'];
    const r = await runGit(cwd, args, {
      timeoutMs: NET_TIMEOUT_MS,
      env: netEnv(options.env),
      onPrompt: options.onPrompt,
    });
    assertOk(r, 'git-error', args.join(' '));
    return { ok: true };
  }

  /** Create a tag at `target` (default HEAD).
   *  `{tag, target, message, annotate, sign}` — see {@link tagCreateArgs}. */
  async function tagCreate(cwd, options = {}) {
    const args = tagCreateArgs(options);
    // 先按本地标签清单查重：git 的 "already exists" 是**本地化**文案
    // （中文环境下是「标签 'x' 已存在」），靠 stderr 正则匹配不住。
    const { tags: existing } = await tags(cwd);
    if (existing.some((t) => t.name === options.tag)) {
      throw new GitCommandError(`标签已存在：${options.tag}`, E_BAD_REQUEST, args.join(' '));
    }
    const r = await runGit(cwd, args);
    if (r.exitCode === 128 && /already exists|已存在/i.test(r.stderr)) {
      throw new GitCommandError(`标签已存在：${options.tag}`, E_BAD_REQUEST, args.join(' '));
    }
    assertOk(r, 'git-error', args.join(' '));
    return { ok: true, tag: options.tag };
  }

  /** Delete a LOCAL tag (`git tag -d`). Dangerous: the UI gates it behind a
   *  triple confirmation. The tag must exist locally (whitelist). */
  async function tagDelete(cwd, { tag } = {}) {
    if (!isValidBranchArg(tag)) throw new GitCommandError('非法标签名', E_BAD_REQUEST);
    const { tags: ts } = await tags(cwd);
    if (!ts.some((t) => t.name === tag)) throw new GitCommandError(`本地标签不存在：${tag}`, E_BAD_REQUEST);
    const args = ['tag', '-d', tag];
    const r = await runGit(cwd, args);
    assertOk(r, 'git-error', args.join(' '));
    return { ok: true, tag };
  }

  /** Delete a tag on a remote: `git push --delete <remote> refs/tags/<tag>`.
   *  The fully qualified refspec keeps a same-named branch untouched, and the
   *  remote is re-checked against `git remote` before use. */
  async function tagDeleteRemote(cwd, { remote, tag } = {}, options = {}) {
    await assertRemote(cwd, remote);
    if (!isValidBranchArg(tag)) throw new GitCommandError('非法标签名', E_BAD_REQUEST);
    // 必须先确认远端真的有这个标签：`git push --delete` 删除**不存在的远端 ref
    // 会返回退出码 0**（实测 git 2.20：只打印 remote warning "Deleting a
    // non-existent ref." 和 `- [deleted] nope`），所以退出码 + stderr 都不可信。
    const { tags: remoteTags } = await tagsRemote(cwd, { remote }, options);
    if (!remoteTags.some((t) => t.name === tag)) {
      throw new GitCommandError(`远程（${remote}）上没有该标签：${tag}`, E_BAD_REQUEST);
    }
    const args = ['push', '--delete', remote, `refs/tags/${tag}`];
    const r = await runGit(cwd, args, {
      timeoutMs: NET_TIMEOUT_MS,
      env: netEnv(options.env),
      onPrompt: options.onPrompt,
    });
    assertOk(r, 'git-error', args.join(' '));
    return { ok: true, remote, tag };
  }

  /** Fetch tags: one remote (`git fetch <remote> --tags`) or all remotes
   *  (`remote === ''` → `git fetch --all --tags`). Never prunes local tags:
   *  `--prune-tags` would delete tags that no longer exist remotely. */
  async function tagsFetch(cwd, { remote = '' } = {}, options = {}) {
    const hasRemote = typeof remote === 'string' && remote !== '';
    if (hasRemote) await assertRemote(cwd, remote);
    const args = hasRemote ? ['fetch', remote, '--tags'] : ['fetch', '--all', '--tags'];
    const r = await runGit(cwd, args, {
      timeoutMs: NET_TIMEOUT_MS,
      env: netEnv(options.env),
      onPrompt: options.onPrompt,
    });
    assertOk(r, 'git-error', args.join(' '));
    return { ok: true, remote };
  }

  /** Tag names present on a remote (`git ls-remote --tags`), used by the
   *  manage dialog to mark 远程已有 / 未推送. Peeled (`^{}`) rows are skipped. */
  async function tagsRemote(cwd, { remote } = {}, options = {}) {
    await assertRemote(cwd, remote);
    const args = ['ls-remote', '--tags', remote];
    const r = await runGit(cwd, args, {
      timeoutMs: NET_TIMEOUT_MS,
      env: netEnv(options.env),
      onPrompt: options.onPrompt,
    });
    assertOk(r, 'git-error', args.join(' '));
    const seen = new Set();
    const list = [];
    for (const line of r.stdout.split(/\r?\n/)) {
      const m = /^([0-9a-f]{4,64})\s+refs\/tags\/(.+?)(\^\{\})?$/.exec(line.trim());
      if (!m || m[3]) continue;
      if (seen.has(m[2])) continue;
      seen.add(m[2]);
      list.push({ name: m[2], oid: m[1] });
    }
    return { remote, tags: list };
  }

  /** The default remote for tracking auto-setup, mirroring git's
   *  checkout.defaultRemote resolution: explicit config → sole remote →
   *  'origin' → first remote. Returns '' when no remote applies.
   *  `remoteList` holds full remote-branch names (`origin/feature`), so the
   *  remote name is the part before the first '/'. */
  async function defaultRemoteName(cwd, remoteList) {
    const cfg = await runGit(cwd, ['config', '--get', 'checkout.defaultRemote']);
    if (cfg.exitCode === 0 && cfg.stdout.trim() && isValidRemoteName(cfg.stdout.trim())) {
      return cfg.stdout.trim();
    }
    const remoteNames = [];
    const seen = new Set();
    for (const r of remoteList) {
      const slash = String(r.name).indexOf('/');
      if (slash <= 0) continue;
      const name = r.name.slice(0, slash);
      if (!seen.has(name)) { seen.add(name); remoteNames.push(name); }
    }
    if (remoteNames.length === 1) return remoteNames[0];
    if (remoteNames.includes('origin')) return 'origin';
    return remoteNames[0] ?? '';
  }

  /** `git branch --set-upstream-to=<remoteBranch> <branchName>`. */
  async function setUpstream(cwd, branchName, remoteBranch) {
    const args = ['branch', `--set-upstream-to=${remoteBranch}`, branchName];
    const r = await runGit(cwd, args);
    assertOk(r, 'git-error', args.join(' '));
  }

  /** Whether a same-named branch actually exists on the remote. Local
   *  remote-tracking refs are a fast path; when stale/missing, `git ls-remote
   *  --heads <remote> <branch>` probes the authoritative remote (short
   *  timeout; a network failure counts as "not present" so we never bind a
   *  tracking relationship speculatively). */
  async function remoteBranchExists(cwd, remoteName, branchName, remoteList) {
    if (remoteList.some((r) => r.name === `${remoteName}/${branchName}`)) return true;
    const r = await runGit(cwd, ['ls-remote', '--heads', remoteName, `refs/heads/${branchName}`], { timeoutMs: 8000 });
    if (r.exitCode !== 0) return false;
    return /^[0-9a-f]{40}\s+refs\/heads\//m.test(r.stdout);
  }

  /** If the branch has no upstream yet, link it to the same-named branch on
   *  the default remote (git's default tracking strategy) — only when that
   *  branch actually exists on the remote. */
  async function maybeSetUpstream(cwd, branchName, remoteList) {
    const dr = await defaultRemoteName(cwd, remoteList);
    if (dr === '') return;
    const exists = await remoteBranchExists(cwd, dr, branchName, remoteList);
    if (!exists) return;
    await setUpstream(cwd, branchName, `${dr}/${branchName}`);
  }

  /** Switch to a local branch (`git checkout <branch>`), or to a remote
   *  branch (`origin/feature`): if a local branch with the same name exists
   *  it is checked out, otherwise `--track` creates it with the upstream
   *  configured. A local branch without an upstream gets linked to the
   *  same-named branch on the default remote (git's default strategy) when
   *  one exists. */
  async function checkout(cwd, { branch, linkCurrent = false, autoReset = false }) {
    if (!isValidBranchArg(branch)) throw new GitCommandError('非法分支名', E_BAD_REQUEST);
    const { local, remote, current } = await branches(cwd);
    const slash = branch.indexOf('/');
    const isRemoteRef = slash > 0 && remote.some((r) => r.name === branch);
    const localName = isRemoteRef ? branch.slice(slash + 1) : branch;
    const localBranch = local.find((b) => b.name === localName);
    let args;
    let after = null;
    if (isRemoteRef) {
      if (localBranch) {
        // A local branch of the same name takes precedence (plain switch);
        // link it to this remote branch if it has no upstream yet.
        if (localBranch.upstream) {
          if (localName === current) return { ok: true, unchanged: true };
          args = ['checkout', '--quiet', localName];
        } else if (localName === current) {
          // Checking out the current branch is a no-op; only link its
          // upstream when the user opted in for this session (linkCurrent).
          if (linkCurrent === true) await setUpstream(cwd, localName, branch);
          return { ok: true, unchanged: true };
        } else {
          args = ['checkout', '--quiet', localName];
          after = () => setUpstream(cwd, localName, branch);
        }
      } else {
        args = ['checkout', '--quiet', '--track', branch];
      }
    } else {
      if (!localBranch) throw new GitCommandError(`本地分支不存在：${branch}`, E_BAD_REQUEST);
      if (localName === current) {
        // No-op checkout of the current branch: do NOT auto-link its
        // upstream by default; only when the user opted in (linkCurrent).
        if (localBranch.upstream === '' && linkCurrent === true) await maybeSetUpstream(cwd, localName, remote);
        return { ok: true, unchanged: true };
      }
      args = ['checkout', '--quiet', branch];
      if (!localBranch.upstream) after = () => maybeSetUpstream(cwd, localName, remote);
    }
    // 「自动 reset」：先把已跟踪文件的改动复位（未跟踪文件不动），保证检出不会被
    // 本地改动挡住。UI 必须在勾选前明确告诉用户会丢弃什么。
    if (autoReset === true) await hardResetToHead(cwd);
    const r = await runGit(cwd, args);
    if (r.exitCode === 128 && /unknown revision|pathspec/i.test(r.stderr)) {
      throw new GitCommandError(r.stderr.trim(), E_BAD_REQUEST, args.join(' '));
    }
    assertOk(r, 'git-error', args.join(' '));
    if (after) await after();
    return { ok: true };
  }

  /** Create a new branch from a base (defaults to current HEAD):
   *  `git checkout -b <name> [<base>]`. The name must not exist yet; the
   *  base may be an existing local branch, a remote branch (`origin/feature`,
   *  which also configures the upstream tracking relationship via `--track`),
   *  or a commit hash (4..40 hex). */
  async function createBranch(cwd, { name, base }) {
    if (!isValidBranchArg(name)) throw new GitCommandError('非法分支名', E_BAD_REQUEST);
    const { local, remote } = await branches(cwd);
    if (local.some((b) => b.name === name)) throw new GitCommandError(`本地分支已存在：${name}`, E_BAD_REQUEST);
    let args;
    if (base !== undefined && base !== '') {
      if (!isValidBranchArg(base)) throw new GitCommandError('非法分支名', E_BAD_REQUEST);
      const isLocal = local.some((b) => b.name === base);
      const isRemote = remote.some((r) => r.name === base);
      const isHash = /^[0-9a-fA-F]{4,40}$/.test(base);
      if (!isLocal && !isRemote && !isHash) throw new GitCommandError(`基准分支不存在：${base}`, E_BAD_REQUEST);
      // Branching "from" the unborn current branch (fresh repo, no commits):
      // there is no commit to branch from, so git would reject the base
      // ("'main' is not a commit and a branch 'x' cannot be created"). Create
      // without a base instead — that just retargets the unborn HEAD.
      const isUnbornBase = isLocal && local.find((b) => b.name === base)?.oid === '';
      args = isRemote
        ? ['checkout', '--quiet', '-b', name, '--track', base]
        : isUnbornBase
          ? ['checkout', '--quiet', '-b', name]
          : ['checkout', '--quiet', '-b', name, base];
    } else {
      args = ['checkout', '--quiet', '-b', name];
    }
    const r = await runGit(cwd, args);
    if (r.exitCode === 128 && /unknown revision|pathspec/i.test(r.stderr)) {
      throw new GitCommandError(r.stderr.trim(), E_BAD_REQUEST, args.join(' '));
    }
    assertOk(r, 'git-error', args.join(' '));
    return { ok: true };
  }

  /** Check out a commit in detached HEAD state: `git checkout --detach <hash>`. */
  async function checkoutCommit(cwd, { hash, autoReset = false }) {
    if (typeof hash !== 'string' || !/^[0-9a-fA-F]{4,40}$/.test(hash)) {
      throw new GitCommandError('非法 hash', E_BAD_REQUEST);
    }
    if (autoReset === true) await hardResetToHead(cwd);
    const args = ['checkout', '--quiet', '--detach', hash];
    const r = await runGit(cwd, args);
    if (r.exitCode === 128 && /unknown revision|pathspec/i.test(r.stderr)) {
      throw new GitCommandError(r.stderr.trim(), E_BAD_REQUEST, args.join(' '));
    }
    assertOk(r, 'git-error', args.join(' '));
    return { ok: true };
  }

  /** Discard index+worktree changes of TRACKED files (`git reset --hard HEAD`).
   *  Untracked files are intentionally left alone (deleting them needs the
   *  separate, triple-confirmed `discard` flow). */
  async function hardResetToHead(cwd) {
    const r = await runGit(cwd, ['reset', '--hard', 'HEAD']);
    assertOk(r, 'git-error', 'reset --hard HEAD');
  }

  /** Reset the current branch to a commit: `git reset --soft|--mixed|--hard <hash>`.
   *  `--hard` discards tracked worktree changes — the UI gates it behind an
   *  explicit confirmation (and shows how many entries are at risk). */
  async function reset(cwd, { hash, mode = 'mixed' } = {}) {
    if (typeof hash !== 'string' || !/^[0-9a-fA-F]{4,40}$/.test(hash)) {
      throw new GitCommandError('非法 hash', E_BAD_REQUEST);
    }
    if (!['soft', 'mixed', 'hard'].includes(mode)) {
      throw new GitCommandError('非法 reset 模式（soft/mixed/hard）', E_BAD_REQUEST);
    }
    const args = ['reset', `--${mode}`, hash];
    const r = await runGit(cwd, args);
    if (r.exitCode === 128 && /unknown revision|bad revision/i.test(r.stderr)) {
      throw new GitCommandError(r.stderr.trim(), E_BAD_REQUEST, args.join(' '));
    }
    assertOk(r, 'git-error', args.join(' '));
    return { ok: true, mode, hash };
  }

  /** In-progress merge state. Locale-independent: keyed off `MERGE_HEAD`
   *  (git's own conflict text is localized, so stderr matching is unreliable).
   *  @returns {{merging: false} | {merging: true, mergeHead, short, subject,
   *            conflicts: string[], message: string}} */
  async function mergeState(cwd) {
    const head = await runGit(cwd, ['rev-parse', '-q', '--verify', 'MERGE_HEAD']);
    if (head.exitCode !== 0 || head.stdout.trim() === '') return { merging: false };
    const mergeHead = head.stdout.trim();
    // ⚠ 必须带 `core.quotepath=false`：否则中文等非 ASCII 文件名会被 git 输出成
    // 八进制转义（`说明书.txt` → `"\350\257\264..."`），既会直接显示在合并横幅里，
    // 也无法再作为路径回传给 git。`runGit` 现在统一注入该配置，这里显式再写一遍
    // 是为了兼容 git < 2.31（那些版本会静默忽略 GIT_CONFIG_* 环境变量注入）。
    const unmerged = await runGit(cwd, ['-c', 'core.quotepath=false', 'diff', '--name-only', '--diff-filter=U']);
    const conflicts = unmerged.exitCode === 0 ? unmerged.stdout.split(/\r?\n/).filter(Boolean) : [];
    const subject = await runGit(cwd, ['log', '--no-walk', '--format=%s', '-1', mergeHead]);
    // MERGE_MSG holds the prefilled merge commit message (editable in the UI);
    // `--git-path` keeps this correct for worktrees/submodules.
    let message = '';
    const gitPath = await runGit(cwd, ['rev-parse', '--git-path', 'MERGE_MSG']);
    if (gitPath.exitCode === 0 && gitPath.stdout.trim() !== '') {
      try { message = readFileSync(path.resolve(cwd, gitPath.stdout.trim()), 'utf8').trim(); } catch { message = ''; }
    }
    return {
      merging: true,
      mergeHead,
      short: mergeHead.slice(0, 7),
      subject: subject.exitCode === 0 ? subject.stdout.trim() : '',
      conflicts,
      message,
    };
  }

  /** Merge a ref (branch / remote branch / commit hash) into the current branch:
   *  `git merge --no-edit <ref>`.
   *  A conflict is NOT an error: the repo is left in the merging state and we
   *  return `{ok:true, conflicted:true, ...mergeState}` so the UI can offer
   *  继续 / 中止。 */
  async function merge(cwd, { ref } = {}) {
    if (typeof ref !== 'string' || ref === '') throw new GitCommandError('缺少合并目标', E_BAD_REQUEST);
    const isHash = /^[0-9a-fA-F]{4,40}$/.test(ref);
    if (!isHash && !isValidBranchArg(ref)) throw new GitCommandError('非法合并目标', E_BAD_REQUEST);
    // 已在合并中时不叠加第二次合并（先继续或中止）
    const pre = await mergeState(cwd);
    if (pre.merging) throw new GitCommandError('已有进行中的合并，请先继续或中止', E_BAD_REQUEST);
    const args = ['merge', '--no-edit', ref];
    const r = await runGit(cwd, args);
    if (r.exitCode !== 0) {
      const state = await mergeState(cwd);
      if (state.merging) return { ok: true, conflicted: true, ...state, ref };
      assertOk(r, 'git-error', args.join(' '));
    }
    return { ok: true, conflicted: false, ref, alreadyUpToDate: /already up to date|已经是最新/i.test(r.stdout) };
  }

  /** Continue (finish) an in-progress merge: commit the resolved result.
   *  Refuses while unmerged paths remain; `message` empty → reuse MERGE_MSG. */
  async function mergeContinue(cwd, { message = '' } = {}) {
    const state = await mergeState(cwd);
    if (!state.merging) throw new GitCommandError('当前没有进行中的合并', E_BAD_REQUEST);
    if (state.conflicts.length > 0) {
      throw new GitCommandError(`还有 ${state.conflicts.length} 个文件未解决冲突`, E_BAD_REQUEST);
    }
    const args = typeof message === 'string' && message.trim() !== ''
      ? ['commit', '-m', message]
      : ['commit', '--no-edit'];
    const r = await runGit(cwd, args);
    if (r.exitCode !== 0 && /nothing to commit|无内容可提交|没有要提交/i.test(r.stderr)) {
      throw new GitCommandError('没有需要提交的合并结果', E_BAD_REQUEST, args.join(' '));
    }
    assertOk(r, 'git-error', args.join(' '));
    return { ok: true };
  }

  /** Abort an in-progress merge (`git merge --abort`) — discards the conflict
   *  resolution work; the UI asks for confirmation. */
  async function mergeAbort(cwd) {
    const state = await mergeState(cwd);
    if (!state.merging) throw new GitCommandError('当前没有进行中的合并', E_BAD_REQUEST);
    const args = ['merge', '--abort'];
    const r = await runGit(cwd, args);
    assertOk(r, 'git-error', args.join(' '));
    return { ok: true };
  }

  return {
    init, branches, graph, commit, repoRootOf, absPath, status, diff, stage, unstage, discard,
    commitWithMessage, remotes, tags, push, pull, fetchAll,
    tagCreate, tagDelete, tagDeleteRemote, tagsFetch, tagsRemote,
    checkout, createBranch, checkoutCommit, scanSubRepos, scanWorkspaceRepos,
    reset, merge, mergeState, mergeContinue, mergeAbort,
    // Git identity / credential management (web-side auth support)
    remoteUrl, parseRemoteUrl, credentialReject, credentialHelperNames,
  };
}
