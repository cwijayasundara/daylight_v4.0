// Reuses: the gh CLI (`gh api` for REST; DAYLIGHT_GH overrides the binary for tests) and resolveConfig. Glue: one GitHub transport interface so every caller is runtime-agnostic.
import { spawnSync } from 'node:child_process';
import { resolveConfig } from './config.ts';

export type R<T> = { ok: true; value: T } | { ok: false; error: string };
export interface PrInfo { number: number; state: 'OPEN' | 'CLOSED' | 'MERGED'; url: string; headSha: string; mergeSha?: string } // mergeSha: the merge commit, when merged (REST only)
export interface RunInfo { id: string; name: string; status: string; conclusion: string | null; url: string; path?: string; headBranch?: string }
export interface GitHub {
  findPr(branch: string): R<PrInfo | undefined>;
  createPr(o: { base: string; head: string; title: string; bodyFile: string }): R<{ url: string }>;
  editPrBody(branch: string, bodyFile: string): R<void>;
  mergePr(branch: string, head: string): R<void>; // squash, pinned to head
  checkRollup(branch: string): R<{ headSha: string; rollup: any[] }>; // rollup in GraphQL statusCheckRollup shape
  runsForCommit(sha: string): R<RunInfo[]>;
  failedLog(runId: string): R<string>; // raw text; the caller trims
  jobLogs(runId: string): R<string>; // every job's log, raw text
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
    jobLogs: (runId) => call(['run', 'view', runId, '--log'], (out) => out),
    issue: (url) => call(['issue', 'view', url, '--json', 'title,body,number,url'], (out) => JSON.parse(out)),
  };
}

const SLUG = /^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/i;
/** owner/name of the repository: the configured github.repo, else the origin remote when it is on GitHub. */
export function repoSlug(cwd: string, configured?: string): string | undefined {
  if (configured) return configured;
  const r = spawnSync('git', ['remote', 'get-url', 'origin'], { cwd, encoding: 'utf8' });
  return r.status === 0 ? r.stdout.trim().match(SLUG)?.[1] : undefined;
}

const up = (s: unknown) => (s == null ? null : String(s).toUpperCase());
/** Job conclusions whose logs explain a red run (not only 'failure': a cancelled or timed-out job is why a run is red too). */
const RED_JOB = new Set(['failure', 'cancelled', 'timed_out', 'action_required', 'startup_failure']);
const NO_REPO = 'no GitHub repository: set github.repo in daylight.yaml';

/** The GitHub REST API through `gh api` (no repository checkout or GraphQL needed). */
export function restGitHub(cwd: string, repo?: string): GitHub {
  const slug = repoSlug(cwd, repo);
  const gh = (args: string[]) => spawnSync(process.env.DAYLIGHT_GH || 'gh', ['api', '-H', 'Accept: application/vnd.github+json', ...args], { cwd, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  /** gh api prints the error body on stdout and a summary on stderr; prefer the API's own message. */
  const why = (r: ReturnType<typeof gh>) => { try { const m = JSON.parse(r.stdout)?.message; if (m) return String(m); } catch { /* not JSON */ } return (r.stderr || r.error?.message || 'gh exited ' + r.status).trim(); };
  const api = <T>(args: string[], pick: (out: string) => T): R<T> => {
    const r = gh(args);
    if (r.status !== 0) return fail(why(r));
    try { return ok(pick(r.stdout)); } catch { return fail('gh api did not print the expected JSON'); }
  };
  const needRepo = <T>(fn: (s: string) => R<T>): R<T> => (slug ? fn(slug) : fail(NO_REPO));
  const findPr = (branch: string): R<PrInfo | undefined> => needRepo((s) => api([`repos/${s}/pulls?head=${s.split('/')[0]}:${branch}&state=all&per_page=100`], (out) => {
    const prs: any[] = JSON.parse(out);
    const p = prs.find((x) => x.state === 'open') ?? [...prs].sort((a, b) => String(b.updated_at).localeCompare(String(a.updated_at)))[0];
    return p && { number: p.number, state: p.merged_at ? 'MERGED' : up(p.state) as PrInfo['state'], url: p.html_url, headSha: p.head?.sha ?? '', ...(p.merged_at && p.merge_commit_sha ? { mergeSha: String(p.merge_commit_sha) } : {}) };
  }));
  /** Resolve the branch's PR, then act on it. */
  const withPr = <T>(branch: string, fn: (s: string, p: PrInfo) => R<T>): R<T> => {
    const f = findPr(branch);
    if (!f.ok) return f;
    return f.value ? fn(slug!, f.value) : fail('no pull request for branch ' + branch);
  };
  /** The concatenated logs of the run's jobs that `keep` selects. */
  const logs = (runId: string, keep: (job: any) => boolean): R<string> => needRepo((s) => {
    const jobs = api([`repos/${s}/actions/runs/${runId}/jobs`], (out) => (JSON.parse(out).jobs as any[]).filter(keep).map((j) => j.id));
    if (!jobs.ok) return jobs;
    let log = '';
    for (const id of jobs.value) {
      const l = api([`repos/${s}/actions/jobs/${id}/logs`], (out) => out);
      if (!l.ok) return l;
      log += l.value;
    }
    return ok(log);
  });
  return {
    findPr,
    createPr: (o) => needRepo((s) => api(['--method', 'POST', `repos/${s}/pulls`, '-f', 'title=' + o.title, '-f', 'head=' + o.head, '-f', 'base=' + o.base, '-F', 'body=@' + o.bodyFile], (out) => ({ url: JSON.parse(out).html_url }))),
    editPrBody: (branch, bodyFile) => withPr(branch, (s, p) => api(['--method', 'PATCH', `repos/${s}/pulls/${p.number}`, '-F', 'body=@' + bodyFile], () => undefined)),
    mergePr: (branch, head) => withPr(branch, (s, p) => api(['--method', 'PUT', `repos/${s}/pulls/${p.number}/merge`, '-f', 'merge_method=squash', '-f', 'sha=' + head], () => undefined)),
    checkRollup: (branch) => withPr(branch, (s, p) => {
      const runs = api([`repos/${s}/commits/${p.headSha}/check-runs?per_page=100`], (out) => (JSON.parse(out).check_runs as any[]).map((c) => ({ __typename: 'CheckRun', name: c.name, status: up(c.status), conclusion: up(c.conclusion), detailsUrl: c.html_url })));
      if (!runs.ok) return runs;
      const sts = api([`repos/${s}/commits/${p.headSha}/status`], (out) => (JSON.parse(out).statuses as any[]).map((c) => ({ __typename: 'StatusContext', context: c.context, state: up(c.state), targetUrl: c.target_url })));
      return sts.ok ? ok({ headSha: p.headSha, rollup: [...runs.value, ...sts.value] }) : sts;
    }),
    runsForCommit: (sha) => needRepo((s) => api([`repos/${s}/actions/runs?head_sha=${sha}&per_page=100`], (out) => (JSON.parse(out).workflow_runs as any[]).map((x) => ({ id: String(x.id), name: x.name, status: x.status, conclusion: x.conclusion ?? null, url: x.html_url, path: x.path, headBranch: x.head_branch })))),
    failedLog: (runId) => logs(runId, (j) => RED_JOB.has(String(j.conclusion))),
    jobLogs: (runId) => logs(runId, () => true),
    issue: (url) => {
      const m = url.match(/github\.com\/([\w.-]+\/[\w.-]+)\/issues\/(\d+)/);
      return m ? api([`repos/${m[1]}/issues/${m[2]}`], (out) => { const i = JSON.parse(out); return { title: i.title, body: i.body ?? '', number: i.number, url: i.html_url }; }) : fail('not a GitHub issue URL: ' + url);
    },
  };
}

/** The transport for a runtime; omitted means the configured one. Cloud talks to the REST API. */
export function github(cwd: string, runtime?: 'local' | 'cloud'): GitHub {
  let rt = runtime, repo: string | undefined;
  try { const cfg = resolveConfig(cwd); rt ??= cfg.runtime ?? 'local'; repo = cfg.github?.repo; } catch { rt ??= 'local'; } // an unreadable config must not break a transport lookup
  return rt === 'cloud' ? restGitHub(cwd, repo) : cliGitHub(cwd);
}
