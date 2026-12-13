// Reuses: restGitHub (runsForCommit, failedLog, jobLogs), ci.logTail and ci.pollSeconds. Glue: wait for the deploy workflow's run on the merge commit and read the URL it printed.
import { restGitHub } from './github.ts';
import { logTail, pollSeconds } from './ci.ts';

const MAX_READ_FAILURES = 3, URL_LINE = /DAYLIGHT_URL=(\S+)/g;
const sleep = (s: number) => new Promise((r) => setTimeout(r, s * 1000));
/** The last DAYLIGHT_URL= value in a log; a line echoing an unexpanded variable does not count. */
const lastUrl = (log: string) => [...log.matchAll(URL_LINE)].map((m) => m[1].replace(/["']+$/, '')).filter((u) => !u.startsWith('$')).at(-1);

/** The merge commit of the branch's pull request when GitHub already merged it; undefined when it is not merged or cannot be read. */
export function mergedPrSha(cwd: string, cfg: any, branch: string): string | undefined {
  const p = restGitHub(cwd, cfg.github?.repo).findPr(branch);
  return p.ok && p.value?.state === 'MERGED' ? p.value.mergeSha : undefined;
}

/** Waits for the run of deploy.remote.workflow on mergeSha: none within ci.appear_s, red, no URL or past deploy.remote.timeout_s is not ok. */
export async function waitForDeploy(cwd: string, cfg: any, mergeSha: string): Promise<{ ok: boolean; url?: string; msg: string; log?: string }> {
  const { workflow, timeout_s } = cfg.deploy.remote, appear_s = Number(cfg.ci.appear_s), poll_s = pollSeconds(cfg);
  const gh = restGitHub(cwd, cfg.github?.repo), sha7 = mergeSha.slice(0, 7), name = 'deploy workflow ' + workflow, start = Date.now();
  for (let failures = 0; ;) {
    const r = gh.runsForCommit(mergeSha), waited = (Date.now() - start) / 1000;
    failures = r.ok ? 0 : failures + 1;
    if (!r.ok && failures >= MAX_READ_FAILURES) return { ok: false, msg: 'could not read the workflow runs for ' + sha7 + ': ' + r.error };
    const run = r.ok ? r.value.find((x) => String(x.path ?? '').endsWith('/' + workflow)) : undefined; // newest first
    if (run && String(run.status).toLowerCase() === 'completed') {
      if (String(run.conclusion).toLowerCase() !== 'success') {
        const l = gh.failedLog(run.id);
        return { ok: false, msg: name + ' failed (' + run.conclusion + ') for ' + sha7 + ': ' + run.url, log: l.ok ? logTail(l.value) : 'could not read the failed log: ' + l.error };
      }
      const l = gh.jobLogs(run.id);
      if (!l.ok) return { ok: false, msg: name + ' succeeded for ' + sha7 + ', but its job logs could not be read: ' + l.error };
      const url = lastUrl(l.value);
      return url ? { ok: true, url, msg: name + ' deployed ' + sha7 + ' to ' + url } : { ok: false, msg: name + ' succeeded for ' + sha7 + ' but printed no DAYLIGHT_URL= line: ' + run.url, log: logTail(l.value) };
    }
    if (!run && r.ok && waited >= appear_s) return { ok: false, msg: name + ' did not start for ' + sha7 + ' within ' + appear_s + 's' };
    if (waited >= Number(timeout_s)) return { ok: false, msg: name + ' did not finish for ' + sha7 + ' within ' + timeout_s + 's' + (run ? ': ' + run.url : '') };
    await sleep(poll_s);
  }
}
