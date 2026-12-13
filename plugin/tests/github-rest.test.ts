import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, chmodSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmp, put } from './helpers.ts';
import { github, restGitHub, repoSlug } from '../src/github.ts';
import { summarize } from '../src/ci.ts';
import { spawnSync } from 'node:child_process';

/** A bash gh: logs its arguments, exits 1 printing fail.json when it exists, else prints the file whose name matches the api path (see route). */
async function withGh<T>(fn: (g: { dir: string; set: (f: string, c: unknown) => void; args: () => string }) => T | Promise<T>): Promise<T> {
  const dir = tmp(), log = join(dir, 'args.log');
  const route = 'case "$*" in *"/merge"*) f=merge;; *"/pulls?"*) f=pulls;; *"/pulls/"*) f=pull;; *"/check-runs"*) f=checks;; *"/status"*) f=status;; *"/actions/runs?"*) f=runs;; *"/logs"*) f=log;; *"/jobs"*) f=jobs;; *"/issues/"*) f=issue;; *) f=other;; esac';
  const gh = put(dir, 'gh', '#!/bin/bash\necho "$@" >> ' + log + '\n' + route + '\nif [ -f ' + dir + '/fail.json ]; then cat ' + dir + '/fail.json; echo "gh: failed" >&2; exit 1; fi\ncat ' + dir + '/$f.json 2>/dev/null\n');
  chmodSync(gh, 0o755);
  const old = process.env.DAYLIGHT_GH; process.env.DAYLIGHT_GH = gh;
  try { return await fn({ dir, set: (f, c) => { put(dir, f + '.json', typeof c === 'string' ? c : JSON.stringify(c)); }, args: () => (existsSync(log) ? readFileSync(log, 'utf8') : '') }); }
  finally { if (old === undefined) delete process.env.DAYLIGHT_GH; else process.env.DAYLIGHT_GH = old; }
}
const pr = (n: number, state: string, updated: string, extra: object = {}) => ({ number: n, state, updated_at: updated, merged_at: null, html_url: 'https://github.com/o/r/pull/' + n, head: { sha: 'sha' + n }, ...extra });

test('findPr picks the open PR, else the most recently updated, and reports merged and the head sha', () => withGh((g) => {
  const gh = restGitHub(g.dir, 'o/r');
  g.set('pulls', [pr(1, 'closed', '2026-01-01'), pr(2, 'open', '2026-01-02')]);
  assert.deepEqual(gh.findPr('feat/x'), { ok: true, value: { number: 2, state: 'OPEN', url: 'https://github.com/o/r/pull/2', headSha: 'sha2' } });
  assert.match(g.args(), /api .*repos\/o\/r\/pulls\?head=o:feat\/x&state=all&per_page=100/);
  g.set('pulls', [pr(1, 'closed', '2026-01-01'), pr(3, 'closed', '2026-02-01', { merged_at: '2026-02-01' })]);
  assert.deepEqual(gh.findPr('b'), { ok: true, value: { number: 3, state: 'MERGED', url: 'https://github.com/o/r/pull/3', headSha: 'sha3' } });
  g.set('pulls', [pr(4, 'closed', '2026-03-01', { merged_at: '2026-03-01', merge_commit_sha: 'm4' })]);
  assert.equal((gh.findPr('b') as any).value.mergeSha, 'm4', 'a merged PR carries its merge commit');
  g.set('pulls', []);
  assert.deepEqual(gh.findPr('b'), { ok: true, value: undefined });
}));

test('createPr and editPrBody send the body from a file', () => withGh((g) => {
  const gh = restGitHub(g.dir, 'o/r');
  g.set('other', { html_url: 'https://github.com/o/r/pull/9' });
  assert.deepEqual(gh.createPr({ base: 'main', head: 'b', title: 'T', bodyFile: 'f.md' }), { ok: true, value: { url: 'https://github.com/o/r/pull/9' } });
  assert.match(g.args(), /--method POST .*repos\/o\/r\/pulls/);
  assert.match(g.args(), /-F body=@f.md/);
  g.set('pulls', [pr(4, 'open', '2026-01-01')]);
  g.set('pull', {});
  const e = gh.editPrBody('b', 'f.md'); assert.deepEqual(e, { ok: true, value: undefined });
  assert.match(g.args(), /--method PATCH .*repos\/o\/r\/pulls\/4/);
}));

test('mergePr squashes pinned to the head and never deletes the branch; a refusal carries the reason', () => withGh((g) => {
  const gh = restGitHub(g.dir, 'o/r');
  g.set('pulls', [pr(5, 'open', '2026-01-01')]);
  g.set('merge', { merged: true });
  assert.equal(gh.mergePr('b', 'abc').ok, true);
  assert.match(g.args(), /--method PUT .*repos\/o\/r\/pulls\/5\/merge/);
  assert.match(g.args(), /-f merge_method=squash/);
  assert.match(g.args(), /-f sha=abc/);
  assert.doesNotMatch(g.args(), /DELETE|git\/refs/);
  g.set('fail', { message: 'Pull Request is not mergeable' });
  const r = gh.mergePr('b', 'abc');
  assert.equal(r.ok, false);
  assert.match(r.ok ? '' : r.error, /not mergeable/);
}));

test('checkRollup maps check runs and statuses to the shape summarize reads', () => withGh((g) => {
  const gh = restGitHub(g.dir, 'o/r');
  g.set('pulls', [pr(6, 'open', '2026-01-01')]);
  const roll = () => { const r = gh.checkRollup('b'); assert.ok(r.ok); assert.equal(r.value.headSha, 'sha6'); return summarize(r.value.rollup); };
  g.set('checks', { check_runs: [{ name: 'a', status: 'completed', conclusion: 'success', html_url: 'u1' }] });
  g.set('status', { statuses: [{ context: 'c', state: 'success', target_url: 'u2' }] });
  assert.equal(roll().state, 'green');
  assert.match(g.args(), /commits\/sha6\/check-runs\?per_page=100/);
  g.set('checks', { check_runs: [{ name: 'a', status: 'in_progress', conclusion: null, html_url: 'u1' }] });
  assert.equal(roll().state, 'pending');
  g.set('checks', { check_runs: [] });
  g.set('status', { statuses: [{ context: 'c', state: 'failure', target_url: 'u2' }] });
  const s = roll();
  assert.equal(s.state, 'red');
  assert.deepEqual(s.failed, [{ name: 'c', url: 'u2' }]);
}));

test('runsForCommit, failedLog and issue', () => withGh((g) => {
  const gh = restGitHub(g.dir, 'o/r');
  g.set('runs', { workflow_runs: [{ id: 7, name: 'ci', status: 'completed', conclusion: 'failure', html_url: 'u', path: '.github/workflows/ci.yml', head_branch: 'b' }] });
  assert.deepEqual(gh.runsForCommit('abc'), { ok: true, value: [{ id: '7', name: 'ci', status: 'completed', conclusion: 'failure', url: 'u', path: '.github/workflows/ci.yml', headBranch: 'b' }] });
  assert.match(g.args(), /actions\/runs\?head_sha=abc&per_page=100/);
  g.set('jobs', { jobs: [{ id: 11, conclusion: 'failure' }, { id: 12, conclusion: 'success' }] });
  g.set('log', 'boom log\n');
  assert.deepEqual(gh.failedLog('7'), { ok: true, value: 'boom log\n' });
  assert.match(g.args(), /actions\/jobs\/11\/logs/);
  assert.doesNotMatch(g.args(), /jobs\/12\/logs/);
  g.set('issue', { title: 'T', body: null, number: 3, html_url: 'https://github.com/o/r/issues/3' });
  assert.deepEqual(gh.issue('https://github.com/o/r/issues/3'), { ok: true, value: { title: 'T', body: '', number: 3, url: 'https://github.com/o/r/issues/3' } });
  assert.match(g.args(), /repos\/o\/r\/issues\/3/);
}));

test('failedLog keeps every non-success job: cancelled, timed_out, action_required, startup_failure', () => withGh((g) => {
  const gh = restGitHub(g.dir, 'o/r');
  g.set('jobs', { jobs: ['failure', 'cancelled', 'timed_out', 'action_required', 'startup_failure', 'success', 'skipped'].map((c, i) => ({ id: 20 + i, conclusion: c })) });
  g.set('log', 'x\n');
  assert.equal(gh.failedLog('7').ok, true);
  for (const id of [20, 21, 22, 23, 24]) assert.match(g.args(), new RegExp('actions/jobs/' + id + '/logs'));
  for (const id of [25, 26]) assert.doesNotMatch(g.args(), new RegExp('actions/jobs/' + id + '/logs'));
}));

test('a missing repository is an error from every method', () => {
  const d = tmp(); spawnSync('git', ['init', '-q'], { cwd: d });
  const gh = restGitHub(d);
  for (const r of [gh.findPr('b'), gh.checkRollup('b'), gh.runsForCommit('x'), gh.failedLog('1'), gh.mergePr('b', 'x'), gh.editPrBody('b', 'f'), gh.createPr({ base: 'm', head: 'b', title: 't', bodyFile: 'f' })]) assert.deepEqual(r, { ok: false, error: 'no GitHub repository: set github.repo in daylight.yaml' });
});

test('repoSlug prefers the configured repo, else parses origin', () => {
  const at = (url?: string) => { const d = tmp(); spawnSync('git', ['init', '-q'], { cwd: d }); if (url) spawnSync('git', ['remote', 'add', 'origin', url], { cwd: d }); return d; };
  assert.equal(repoSlug(at('https://github.com/x/y.git'), 'o/r'), 'o/r');
  assert.equal(repoSlug(at('https://github.com/o/r.git')), 'o/r');
  assert.equal(repoSlug(at('git@github.com:o/r.git')), 'o/r');
  assert.equal(repoSlug(at('https://gitlab.com/o/r.git')), undefined);
  assert.equal(repoSlug(at()), undefined);
});

test('github(cwd, cloud) is the REST transport, local stays the CLI', () => withGh((g) => {
  assert.deepEqual(github(g.dir, 'cloud').findPr('b'), { ok: false, error: 'no GitHub repository: set github.repo in daylight.yaml' });
  g.set('other', JSON.stringify({ state: 'OPEN', url: 'https://github.com/o/r/pull/9' }));
  assert.equal(github(g.dir, 'local').findPr('b').ok, true);
  assert.match(g.args(), /^pr view b/);
}));
