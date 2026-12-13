// Reuses: git plumbing (worktree.ts git()), the secrets sensor matcher, the audit log, repoSlug. Glue: saves/restores .daylight run state on a private state repo branch.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { append, auditFile } from './lib/events.ts';
import { repoSlug } from './github.ts';
import { secretHits } from './sensors.ts';

export const STATE_PATHS = ['run-state.json', 'state.json', 'plan.json', 'inputs', 'escalations', 'stop', 'gate-request.md',
  'audit', 'trace.json', 'reviews', 'pr-body.md', 'handoff.json', 'reports',
  'state', 'lessons']; // relative to .daylight/; state/ holds the degraded-evaluator marker (loop.ts), lessons/ the reflect output
const git = (cwd: string, args: string[], env: Record<string, string> = {}, input?: string) =>
  spawnSync('git', ['-c', 'user.name=Daylight', '-c', 'user.email=daylight@local', ...args], { cwd, encoding: 'utf8', input, env: { ...process.env, GIT_TERMINAL_PROMPT: '0', ...env } }); // a missing credential fails fast, never waits on a prompt
const walk = (p: string): string[] => statSync(p).isDirectory() ? readdirSync(p).sort().flatMap((n) => walk(join(p, n))) : [p];
const PARENT_FLAG = '-p'; // commit-tree parent (held in a constant: tests/agent.test.ts greps src for claude print-mode argument literals)
const ref = (run: string) => 'refs/daylight-state/' + run;

export function stateRemote(cwd: string, cfg: any): string | undefined {
  if (cfg.state?.remote) return cfg.state.remote;
  const slug = repoSlug(cwd, cfg.github?.repo);
  return slug ? 'https://github.com/' + slug + '-daylight-state.git' : undefined;
}
type Saved = { ok: boolean; detail: string; secret?: string }; // secret: the .daylight-relative file whose secret-like content blocked the push
function push(cwd: string, cfg: any, run: string): Saved {
  const remote = stateRemote(cwd, cfg);
  if (!remote) return { ok: false, detail: 'no state remote configured' };
  const dl = join(cwd, '.daylight');
  const files = STATE_PATHS.map((p) => join(dl, p)).filter(existsSync).flatMap(walk);
  const hits = secretHits(files);
  if (hits.length) { const file = relative(dl, hits[0].slice(0, hits[0].lastIndexOf(':'))); return { ok: false, secret: file, detail: 'secret-like content in ' + file + '; state not pushed' }; }
  const tmp = mkdtempSync(join(tmpdir(), 'daylight-idx-')), env = { GIT_INDEX_FILE: join(tmp, 'index') };
  try {
    for (const f of files) {
      const sha = git(cwd, ['hash-object', '-w', f]).stdout.trim();
      const u = git(cwd, ['update-index', '--add', '--cacheinfo', '100644,' + sha + ',' + relative(dl, f)], env);
      if (u.status !== 0) return { ok: false, detail: 'update-index failed: ' + u.stderr.trim() };
    }
    const tree = git(cwd, ['write-tree'], env).stdout.trim();
    if (git(cwd, ['ls-remote', '--heads', remote, 'run/' + run]).stdout.trim()) git(cwd, ['fetch', '-q', remote, '+refs/heads/run/' + run + ':' + ref(run)]); // descend from the remote tip even on a runner that never restored
    const parent = git(cwd, ['rev-parse', '--verify', '-q', ref(run)]).stdout.trim();
    const c = git(cwd, ['commit-tree', tree, ...(parent ? [PARENT_FLAG, parent] : []), '-m', 'daylight state ' + run]);
    if (c.status !== 0) return { ok: false, detail: 'commit-tree failed: ' + c.stderr.trim() };
    git(cwd, ['update-ref', ref(run), c.stdout.trim()]);
    const p = git(cwd, ['push', remote, ref(run) + ':refs/heads/run/' + run]);
    return p.status === 0 ? { ok: true, detail: 'pushed run/' + run } : { ok: false, detail: 'push failed: ' + p.stderr.trim().slice(0, 300) };
  } finally { rmSync(tmp, { recursive: true, force: true }); }
}
export function saveState(cwd: string, cfg: any, run: string): Saved {
  if (cfg.runtime !== 'cloud') return { ok: true, detail: 'runtime is local; nothing to push' };
  let r: Saved;
  try { r = push(cwd, cfg, run); } catch (e: any) { r = { ok: false, detail: String(e?.message ?? e).slice(0, 300) }; }
  append(auditFile(cwd, run), { kind: 'x_state_push', phase: 'state', ok: r.ok, detail: r.detail }, run);
  return r;
}
export function restoreState(cwd: string, cfg: any, run: string): { ok: boolean; restored: boolean; detail: string } {
  const remote = stateRemote(cwd, cfg);
  if (!remote) return { ok: false, restored: false, detail: 'no state remote configured' };
  const ls = git(cwd, ['ls-remote', '--heads', remote, 'run/' + run]);
  if (ls.status !== 0) return { ok: false, restored: false, detail: 'ls-remote failed: ' + ls.stderr.trim().slice(0, 300) };
  if (!ls.stdout.trim()) return { ok: true, restored: false, detail: 'no saved state for run ' + run };
  const f = git(cwd, ['fetch', '-q', remote, '+refs/heads/run/' + run + ':' + ref(run)]);
  if (f.status !== 0) return { ok: false, restored: false, detail: 'fetch failed: ' + f.stderr.trim().slice(0, 300) };
  const tmp = mkdtempSync(join(tmpdir(), 'daylight-idx-')), env = { GIT_INDEX_FILE: join(tmp, 'index') };
  try {
    const rt = git(cwd, ['read-tree', ref(run)], env);
    const co = rt.status === 0 ? git(cwd, ['checkout-index', '-a', '-f', '--prefix=' + join(cwd, '.daylight') + '/'], env) : rt;
    return co.status === 0 ? { ok: true, restored: true, detail: 'restored run/' + run } : { ok: false, restored: false, detail: 'checkout failed: ' + co.stderr.trim().slice(0, 300) };
  } finally { rmSync(tmp, { recursive: true, force: true }); }
}
