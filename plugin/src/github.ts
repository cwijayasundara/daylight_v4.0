// Reuses: the gh CLI (DAYLIGHT_GH overrides the binary for tests) and resolveConfig. Glue: one GitHub transport interface so every caller is runtime-agnostic.
import { spawnSync } from 'node:child_process';
import { resolveConfig } from './config.ts';

export type R<T> = { ok: true; value: T } | { ok: false; error: string };
export interface PrInfo { number: number; state: 'OPEN' | 'CLOSED' | 'MERGED'; url: string; headSha: string }
export interface RunInfo { id: string; name: string; status: string; conclusion: string | null; url: string; path?: string; headBranch?: string }
export interface GitHub {
  findPr(branch: string): R<PrInfo | undefined>;
  createPr(o: { base: string; head: string; title: string; bodyFile: string }): R<{ url: string }>;
  editPrBody(branch: string, bodyFile: string): R<void>;
  mergePr(branch: string, head: string): R<void>; // squash, pinned to head
  checkRollup(branch: string): R<{ headSha: string; rollup: any[] }>; // rollup in GraphQL statusCheckRollup shape
  runsForCommit(sha: string): R<RunInfo[]>;
  failedLog(runId: string): R<string>; // raw text; the caller trims
  issue(url: string): R<{ title: string; body: string; number: number; url: string }>;
}

const ok = <T>(value: T): R<T> => ({ ok: true, value });
const fail = (error: string): R<never> => ({ ok: false, error });

export function cliGitHub(cwd: string): GitHub {
  const gh = (args: string[]) => spawnSync(process.env.DAYLIGHT_GH || 'gh', args, { cwd, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  const why = (r: ReturnType<typeof gh>) => (r.stderr || r.error?.message || 'gh exited ' + r.status).trim();
  /** Run gh and parse its stdout with `pick`; a non-zero exit or a parse failure is an error. */
  const call = <T>(args: string[], pick: (out: string) => T, bad = 'gh did not print JSON'): R<T> => {
    const r = gh(args);
    if (r.status !== 0) return fail(why(r));
    try { return ok(pick(r.stdout)); } catch { return fail(bad); }
  };
  const list = (out: string) => { const v = JSON.parse(out); if (!Array.isArray(v)) throw new Error('not a list'); return v; };
  return {
    findPr: (branch) => call(['pr', 'view', branch, '--json', 'state,url'], (out) => { const p = JSON.parse(out); return { number: Number(String(p.url).match(/\/pull\/(\d+)/)?.[1] ?? 0), state: p.state, url: p.url, headSha: '' }; }), // the gh args stay as today; the head comes from checkRollup
    createPr: (o) => call(['pr', 'create', '--base', o.base, '--head', o.head, '--title', o.title, '--body-file', o.bodyFile], (out) => ({ url: out.trim() })),
    editPrBody: (branch, bodyFile) => call(['pr', 'edit', branch, '--body-file', bodyFile], () => undefined),
    mergePr: (branch, head) => call(['pr', 'merge', branch, '--squash', '--delete-branch', '--match-head-commit', head], () => undefined),
    checkRollup: (branch) => call(['pr', 'view', branch, '--json', 'headRefOid,statusCheckRollup'], (out) => { const p = JSON.parse(out); return { headSha: p?.headRefOid, rollup: p?.statusCheckRollup ?? [] }; }),
    runsForCommit: (sha) => call(['run', 'list', '--commit', sha, '--json', 'status,conclusion,name,url'], (out) => list(out).map((x) => ({ id: String(x.url ?? '').match(/\/runs\/(\d+)/)?.[1] ?? '', name: x.name, status: x.status, conclusion: x.conclusion ?? null, url: x.url })), 'gh did not print a JSON list'),
    failedLog: (runId) => call(['run', 'view', runId, '--log-failed'], (out) => out),
    issue: (url) => call(['issue', 'view', url, '--json', 'title,body,number,url'], (out) => JSON.parse(out)),
  };
}

/** The transport for a runtime; omitted means the configured one. Cloud has no REST transport yet, so it uses the gh CLI until one is added. */
export function github(cwd: string, runtime?: 'local' | 'cloud'): GitHub {
  let rt = runtime;
  if (!rt) { try { rt = resolveConfig(cwd).runtime ?? 'local'; } catch { rt = 'local'; } } // an unreadable config must not break a transport lookup
  return rt === 'cloud' ? cliGitHub(cwd) : cliGitHub(cwd);
}
