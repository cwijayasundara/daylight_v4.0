// Cloud end of run: merge through the REST transport, then wait for the deploy workflow on the merge commit (Task 6).
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync, chmodSync } from 'node:fs';
import { join } from 'node:path';
import { tmp, put, events, cli } from './helpers.ts';
import { cloudFixture, sh } from './pipelinelib.ts';
import { waitForDeploy } from '../src/remotedeploy.ts';
import { verifyDelivery } from '../src/delivery.ts';

/** A bash gh that prints runs.json, jobs.json or log.txt by api path and logs its arguments. */
async function withGh<T>(fn: (g: { dir: string; set: (f: string, c: unknown) => void; args: () => string }) => T | Promise<T>): Promise<T> {
  const dir = tmp(), log = join(dir, 'args.log');
  const gh = put(dir, 'gh', '#!/bin/bash\necho "$@" >> ' + log + '\ncase "$*" in *"/actions/runs?"*) cat ' + dir + '/runs.json;; *"/jobs/"*"/logs"*) cat ' + dir + '/log.txt;; *"/jobs"*) cat ' + dir + '/jobs.json;; *) echo "{}";; esac\n');
  chmodSync(gh, 0o755);
  const old = process.env.DAYLIGHT_GH; process.env.DAYLIGHT_GH = gh;
  try { return await fn({ dir, set: (f, c) => { put(dir, f, typeof c === 'string' ? c : JSON.stringify(c)); }, args: () => (existsSync(log) ? readFileSync(log, 'utf8') : '') }); }
  finally { if (old === undefined) delete process.env.DAYLIGHT_GH; else process.env.DAYLIGHT_GH = old; }
}
const SHA = 'abc1234def5678';
const cfg = (timeout_s = 5) => ({ github: { repo: 'o/r' }, ci: { appear_s: 0, poll_s: 0 }, deploy: { target: 'remote', remote: { workflow: 'deploy-cloudrun.yml', timeout_s, url_output: 'log-line' } } });
const wf = (name: string, status: string, conclusion: string | null, id = 9) => ({ id, name, status, conclusion, html_url: 'https://github.com/o/r/actions/runs/' + id, path: '.github/workflows/' + name, head_branch: 'main' });

test('a green deploy run yields the last DAYLIGHT_URL= from its job logs', () => withGh(async (g) => {
  g.set('runs.json', { workflow_runs: [wf('ci.yml', 'completed', 'success', 8), wf('deploy-cloudrun.yml', 'completed', 'success')] });
  g.set('jobs.json', { jobs: [{ id: 1, conclusion: 'success' }, { id: 2, conclusion: 'success' }] });
  g.set('log.txt', '2026Z Run echo "DAYLIGHT_URL=$URL"\n2026Z DAYLIGHT_URL=https://app-abc.a.run.app\n');
  const r = await waitForDeploy(g.dir, cfg(), SHA);
  assert.equal(r.ok, true, r.msg); assert.equal(r.url, 'https://app-abc.a.run.app');
  assert.match(g.args(), /repos\/o\/r\/actions\/runs\?head_sha=abc1234def5678/);
  assert.match(g.args(), /actions\/runs\/9\/jobs/); assert.match(g.args(), /actions\/jobs\/1\/logs/); assert.match(g.args(), /actions\/jobs\/2\/logs/);
}));

test('a green deploy run without a DAYLIGHT_URL= line is not ok', () => withGh(async (g) => {
  g.set('runs.json', { workflow_runs: [wf('deploy-cloudrun.yml', 'completed', 'success')] });
  g.set('jobs.json', { jobs: [{ id: 1, conclusion: 'success' }] }); g.set('log.txt', 'deployed\n');
  const r = await waitForDeploy(g.dir, cfg(), SHA);
  assert.equal(r.ok, false); assert.match(r.msg, /printed no DAYLIGHT_URL=/); assert.match(r.msg, /deploy-cloudrun\.yml/);
}));

test('a red deploy run is not ok and carries the failed job log', () => withGh(async (g) => {
  g.set('runs.json', { workflow_runs: [wf('deploy-cloudrun.yml', 'completed', 'failure')] });
  g.set('jobs.json', { jobs: [{ id: 3, conclusion: 'failure' }] }); g.set('log.txt', 'step 1\nERROR: Permission denied on Cloud Run\n');
  const r = await waitForDeploy(g.dir, cfg(), SHA);
  assert.equal(r.ok, false); assert.match(r.msg, /deploy workflow deploy-cloudrun\.yml failed \(failure\) for abc1234/);
  assert.match(r.log ?? '', /Permission denied on Cloud Run/);
}));

test('no deploy run within ci.appear_s stops naming the workflow (Review Focus 3)', () => withGh(async (g) => {
  g.set('runs.json', { workflow_runs: [] });
  const r = await waitForDeploy(g.dir, cfg(), SHA);
  assert.deepEqual(r, { ok: false, msg: 'deploy workflow deploy-cloudrun.yml did not start for abc1234 within 0s' });
}));

test('another workflow on the same sha is ignored', () => withGh(async (g) => {
  g.set('runs.json', { workflow_runs: [wf('ci.yml', 'completed', 'failure', 8), wf('other/deploy-cloudrun.yml.bak', 'completed', 'success', 10)] });
  const r = await waitForDeploy(g.dir, cfg(), SHA);
  assert.equal(r.ok, false); assert.match(r.msg, /did not start for abc1234/);
}));

test('a deploy run still going at deploy.remote.timeout_s times out', () => withGh(async (g) => {
  g.set('runs.json', { workflow_runs: [wf('deploy-cloudrun.yml', 'in_progress', null)] });
  const r = await waitForDeploy(g.dir, cfg(0), SHA);
  assert.equal(r.ok, false); assert.match(r.msg, /deploy workflow deploy-cloudrun\.yml did not finish for abc1234 within 0s/);
}));

test('deploy --remote prints the URL of the deploy run for --sha', () => withGh((g) => {
  put(g.dir, 'daylight.yaml', 'gates:\n  design: { approver: agent }\n  pr: { approver: agent }\ngithub:\n  repo: o/r\nci: { appear_s: 0, poll_s: 0 }\ndeploy:\n  target: remote\n  remote: { workflow: deploy-cloudrun.yml, timeout_s: 5 }\n');
  g.set('runs.json', { workflow_runs: [wf('deploy-cloudrun.yml', 'completed', 'success')] });
  g.set('jobs.json', { jobs: [{ id: 1, conclusion: 'success' }] }); g.set('log.txt', 'DAYLIGHT_URL=https://x.run.app\n');
  const r = cli(['deploy', '--remote', '--sha', SHA], { cwd: g.dir });
  assert.equal(r.code, 0, r.err); assert.equal(r.out.trim(), 'https://x.run.app');
  g.set('runs.json', { workflow_runs: [] });
  const n = cli(['deploy', '--remote', '--sha', SHA], { cwd: g.dir });
  assert.equal(n.code, 1); assert.match(n.err, /did not start for abc1234/);
}));

test('delivery: target remote runs the compose check like local', async () => {
  const r = await verifyDelivery(tmp(), { deploy: { target: 'remote' } });
  assert.equal(r.ok, false); assert.match(r.msg, /docker-compose\.yml does not exist/);
});

test('delivery: target remote refuses a compose file with more than one service, before docker runs', async () => {
  const d = tmp(), log = join(d, 'docker.log');
  put(d, 'docker-compose.yml', 'services:\n  app:\n    build: .\n  db:\n    image: postgres\n');
  const docker = put(d, 'docker-stub', '#!/bin/bash\necho "$@" >> ' + log + '\n'); chmodSync(docker, 0o755);
  const old = process.env.DAYLIGHT_DOCKER; process.env.DAYLIGHT_DOCKER = docker;
  try {
    const r = await verifyDelivery(d, { deploy: { target: 'remote' } });
    assert.equal(r.ok, false); assert.match(r.msg, /exactly one service \(found 2\)/);
    assert.equal(existsSync(log), false, 'docker never ran');
    put(d, 'docker-compose.yml', 'services:\n  - app\n');
    assert.match((await verifyDelivery(d, { deploy: { target: 'remote' } })).msg, /must be a map/);
  } finally { if (old === undefined) delete process.env.DAYLIGHT_DOCKER; else process.env.DAYLIGHT_DOCKER = old; }
});

const show = (r: any) => JSON.stringify(r.res) + '\n' + String(r.err).slice(-2000);

test('cloud pipeline: merge through REST, then the deploy workflow URL; no docker deploy on the VM', () => {
  const f = cloudFixture(); const r = f.run();
  assert.equal(r.res.stage, 'done', show(r)); assert.equal(r.res.ok, true);
  assert.match(r.res.msg, /https:\/\/app-abc\.a\.run\.app/);
  const sha = sh(f.bare, 'git rev-parse main').stdout.trim();
  const dep = events(f.d, 'e1').find((e) => e.kind === 'x_deploy_result');
  assert.equal(dep?.ok, true); assert.equal(dep?.url, 'https://app-abc.a.run.app'); assert.equal(dep?.sha, sha);
  assert.match(f.ghLog(), /--method PUT .*repos\/o\/r\/pulls\/1\/merge/);
  assert.match(f.ghLog(), new RegExp('actions/runs\\?head_sha=' + sha));
  assert.doesNotMatch(f.dockerLog(), /compose .*up -d/, 'no local docker deploy');
});

test('cloud pipeline: a red deploy workflow stops at deploy with the failed log in the gate request', () => {
  const f = cloudFixture(); const r = f.run([], 'e1', { STUB_DEPLOY: 'failure' });
  assert.equal(r.res.stage, 'deploy', show(r)); assert.equal(r.res.ok, false);
  const req = join(f.d, '.daylight/gate-request.md'); assert.ok(existsSync(req));
  assert.match(readFileSync(req, 'utf8'), /Permission denied on Cloud Run service app/);
  assert.equal(events(f.d, 'e1').find((e) => e.kind === 'x_deploy_result')?.ok, false);
});

test('cloud pipeline: after a red deploy, resume finds the merged PR and waits for its deploy again; no second merge', () => {
  const f = cloudFixture(); const r = f.run([], 'e1', { STUB_DEPLOY: 'failure' });
  assert.equal(r.res.stage, 'deploy', show(r));
  const req = readFileSync(join(f.d, '.daylight/gate-request.md'), 'utf8');
  assert.match(req, /re-run the failed deploy workflow on GitHub/); assert.match(req, /run prd\.md --resume/);
  const sha = sh(f.bare, 'git rev-parse main').stdout.trim();
  const r2 = f.run(['--resume']);
  assert.equal(r2.res.stage, 'done', show(r2)); assert.match(r2.res.msg, /https:\/\/app-abc\.a\.run\.app/);
  assert.equal((f.ghLog().match(/--method PUT .*pulls\/1\/merge/g) ?? []).length, 1, 'merged once');
  assert.equal(sh(f.bare, 'git rev-parse main').stdout.trim(), sha, 'main did not move');
  const dep = events(f.d, 'e1').filter((e) => e.kind === 'x_deploy_result').at(-1);
  assert.deepEqual([dep?.ok, dep?.sha], [true, sha]);
  assert.ok(events(f.d, 'e1').some((e) => e.kind === 'x_resume_merged' && e.sha === sha));
});

test('cloud pipeline: done needs the FINAL state save, not any earlier one', () => {
  const f = cloudFixture(); const r = f.run([], 'e1', { STUB_BREAK_STATE: f.state });
  assert.equal(r.res.ok, false, show(r)); assert.equal(r.res.stage, 'state', show(r));
  assert.match(r.res.msg, /run state could not be saved to the state repo/);
  assert.ok(events(f.d, 'e1').some((e) => e.kind === 'x_state_push' && e.ok === true), 'earlier saves had succeeded');
});

test('cloud pipeline: secret-like content in the state copy stops the run for a human, naming the file', () => {
  const f = cloudFixture(); put(f.d, '.daylight/reports/leak.md', 'key AKIA' + 'ABCDEFGHIJKLMNOP\n');
  const r = f.run(['--stop-after', 'plan']);
  assert.equal(r.res.ok, false, show(r)); assert.equal(r.res.stage, 'state', show(r));
  assert.match(r.res.msg, /secret-like content in \.daylight\/reports\/leak\.md/);
  assert.equal(f.count('plan'), 0, 'the run stopped at the first save, before the plan');
  const req = readFileSync(join(f.d, '.daylight/gate-request.md'), 'utf8');
  assert.match(req, /\.daylight\/reports\/leak\.md/); assert.match(req, /--resume/);
  assert.equal(sh(f.state, 'git branch --list').stdout.trim(), '', 'nothing pushed to the state repo');
});

test('cloud pipeline: a state repo that never takes a push is never done (Review Focus 2)', () => {
  const f = cloudFixture((y) => y, join(tmp(), 'missing.git')); const r = f.run();
  assert.notEqual(r.res.stage, 'done', show(r)); assert.equal(r.res.ok, false);
  assert.equal(r.res.stage, 'state'); assert.match(r.res.msg, /run state could not be saved to the state repo/);
});
