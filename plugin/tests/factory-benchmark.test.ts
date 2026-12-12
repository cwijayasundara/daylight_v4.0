import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { cli, tmp, put, MIN_YAML } from './helpers.ts';
import { loadSuite, schedule, runMatrix, gitRunner, benchmarkRun, validateReport, workflowsTrigger, runnerIdentity, trialDir, childEnv, type TrialResult, type Runner } from '../src/factory-benchmark.ts';
import { append, auditFile } from '../src/lib/events.ts';

const git = (d: string, a: string[]) => { const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { cwd: d, encoding: 'utf8' }); assert.equal(r.status, 0, a.join(' ') + r.stderr); return r.stdout.trim(); };
const WF = 'on:\n  pull_request:\n    branches: [main]\njobs: {}\n';
const WF_OK = 'on:\n  pull_request:\n    branches: [main, "bench/**"]\njobs: {}\n';
const FULL_EV = { tests: ['e'], trace: ['e'], judge: ['e'], codeReview: ['e'], securityReview: ['e'], ci: ['e'] };
const CFG = (n: number) => MIN_YAML + 'ci:\n  required_checks: [test]\nretries:\n  task: ' + n + '\n';

/** A bare origin with four commits (main has moved past the pinned ones) and a suite of three cases. */
function fixture(o: { reps?: number; wf?: string; cfgB?: string } = {}) {
  const w = tmp(), seed = join(w, 'seed'), bare = join(w, 'origin.git');
  put(seed, 'src/app.ts', 'v0\n'); put(seed, '.github/workflows/ci.yml', o.wf ?? WF_OK); put(seed, 'daylight.yaml', 'deploy:\n  target: local\n');
  git(seed, ['init', '-q', '-b', 'main']); git(seed, ['add', '-A']); git(seed, ['commit', '-qm', 'c0']); const shas = [git(seed, ['rev-parse', 'HEAD'])];
  for (const n of [1, 2, 3]) { put(seed, 'src/app.ts', 'v' + n + '\n'); git(seed, ['commit', '-qam', 'c' + n]); shas.push(git(seed, ['rev-parse', 'HEAD'])); }
  git(w, ['clone', '-q', '--bare', seed, bare]);
  put(w, 'a.yaml', CFG(3)); put(w, 'b.yaml', o.cfgB ?? CFG(2));
  for (const c of ['small', 'multi', 'ci']) put(w, 'inputs/' + c + '.md', '# ' + c + '\n- **AC-1** works.\n');
  const suite = (extra = '') => put(w, 'suite.yaml', 'name: pilot\nrepo: origin.git\nrepetitions: ' + (o.reps ?? 1) + '\n' + extra + 'variants:\n  - { name: base, configFile: a.yaml }\n  - { name: cand, configFile: b.yaml }\ncases:\n' +
    ['small', 'multi', 'ci'].map((c, i) => '  - id: ' + c + '\n    baseRef: main\n    baseSha: ' + shas[i] + '\n    inputFile: inputs/' + c + '.md\n    successDescription: { text: "it works", acceptanceChecks: [AC-1], requiredChecks: [test] }\n').join(''));
  suite();
  return { w, bare, shas, suite, file: join(w, 'suite.yaml') };
}
const res = (t: any, o: Partial<TrialResult> = {}): TrialResult => ({ case: t.case.id, variant: t.variant.name, rep: t.rep, branch: t.branch, run: t.run, baseSha: t.case.baseSha, status: 'measured', reviewReady: false, seconds: 10, costUsd: 0, unpricedCalls: 0, metered: true, touchpoints: 0, runner: 'r', ...o });

test('suite validation: unique ids and names, exact SHAs, suite-relative files, one differing key reported with both values', () => {
  const f = fixture(); const s = loadSuite(f.file);
  assert.deepEqual(s.cases.map((c) => c.id), ['small', 'multi', 'ci']); assert.ok(s.cases[0].inputFile.startsWith(f.w));
  assert.deepEqual(s.diff, { key: 'retries.task', values: [3, 2] }); assert.equal(s.repetitions, 1);
  const bad = (text: string, re: RegExp) => { writeFileSync(f.file, text); assert.throws(() => loadSuite(f.file), re); };
  const ok = readFileSync(f.file, 'utf8');
  bad(ok.replace('id: multi', 'id: small'), /unique/); bad(ok.replace('name: cand', 'name: base'), /unique/);
  bad(ok.replace(f.shas[0], f.shas[0].slice(0, 10)), /40-character/); bad(ok.replace('inputs/ci.md', 'inputs/none.md'), /file not found/);
  bad(ok.replace('[AC-1]', '[AC-9]'), /AC-9 is not in/); bad(ok.replace('requiredChecks: [test]', 'requiredChecks: [lint]'), /required check lint/);
  put(f.w, 'b.yaml', CFG(2) + 'models:\n  generator: claude-haiku-5-5\n'); bad(ok, /exactly one resolved configuration key, found models.generator, retries.task/);
  put(f.w, 'b.yaml', CFG(3)); bad(ok, /found none/);
});

test('the matrix schedules cases x variants x repetitions; both variants get the same cases and 40-character SHAs; failures stay in the denominator', async () => {
  const f = fixture({ reps: 2 }), s = loadSuite(f.file), seen: any[] = [];
  const runner: Runner = async (t) => { seen.push(t); if (t.case.id === 'ci') throw new Error('boom'); return res(t, { reviewReady: t.variant.name === 'cand' }); };
  const r = await runMatrix(s, runner);
  assert.equal(seen.length, 3 * 2 * 2); assert.equal(r.scheduled, 12); assert.equal(r.trials.length, 12);
  for (const v of ['base', 'cand']) assert.deepEqual(seen.filter((t) => t.variant.name === v).map((t) => t.case.id + t.case.baseSha + t.rep), seen.filter((t) => t.variant.name !== v).map((t) => t.case.id + t.case.baseSha + t.rep));
  assert.ok(seen.every((t) => /^[0-9a-f]{40}$/.test(t.case.baseSha)));
  assert.ok(seen.every((t) => t.branch === 'bench/pilot/' + t.case.id + '/' + t.variant.name + '/' + t.rep)); assert.equal(new Set(seen.map((t) => t.run)).size, 12);
  assert.deepEqual(r.arms.map((a) => [a.scheduled, a.reviewReady, a.launchFailures]), [[6, 0, 2], [6, 4, 2]]);
  assert.match(r.trials.find((t) => t.case === 'ci')!.reason!, /boom/); assert.equal(schedule(s).length, 12);
});

test('winner needs a review-ready gap of ceil(repetitions * cases / 2); otherwise null with insufficient sample', async () => {
  const s = loadSuite(fixture().file); // 3 cases x 1 repetition: gap of 2 needed
  const wins = (n: number, stubbed = false) => runMatrix(s, async (t) => res(t, { reviewReady: t.variant.name === 'cand' && s.cases.findIndex((c) => c.id === t.case.id) < n }), { stubbed });
  assert.deepEqual((await wins(2)).winner, { name: 'cand', reason: 'review-ready counts differ by 2 (needs 2)' });
  assert.deepEqual(await wins(1).then((r) => r.winner), { name: null, reason: 'insufficient sample' });
  assert.equal((await wins(3, true)).winner.name, null); assert.equal((await wins(3, true)).mode, 'stubbed');
  const other = await runMatrix(s, async (t) => res(t, { reviewReady: t.variant.name === 'cand', runner: 'host-' + t.variant.name }));
  assert.equal(other.comparable, false); assert.equal(other.winner.name, null);
});

test('cost per success: unavailable with no success or incomplete metering; failed-trial spend counts', async () => {
  const s = loadSuite(fixture().file);
  const run = (f: (t: any) => Partial<TrialResult>) => runMatrix(s, async (t) => res(t, f(t))).then((r) => r.arms);
  const one = await run((t) => t.variant.name === 'base' ? (t.case.id === 'small' ? { reviewReady: true, costUsd: 1 } : { costUsd: 1 }) : {});
  assert.equal(one[0].costPerSuccess, 3); assert.equal(one[0].totalKnownCostUsd, 3); assert.equal(one[1].costPerSuccess, null);
  const unmetered = await run((t) => t.variant.name === 'base' ? { reviewReady: true, costUsd: 1, unpricedCalls: t.case.id === 'ci' ? 2 : 0 } : {});
  assert.equal(unmetered[0].costPerSuccess, null); assert.equal(unmetered[0].unpricedCalls, 2); assert.equal(unmetered[0].totalKnownCostUsd, 3);
  const slow = await run((t) => t.variant.name === 'base' ? (t.case.id === 'small' ? { reviewReady: true, seconds: 4 } : { seconds: 100 }) : {});
  assert.equal(slow[0].handoffSecondsMean, 4); assert.equal(slow[0].failedElapsedSeconds, 200);
});

test('git trials: pinned base plus a one-file config commit, pushed before the run and deleted after; bad SHAs and workflows are launch failures', async () => {
  const f = fixture(); writeFileSync(f.file, readFileSync(f.file, 'utf8').replace('ci\n    baseRef: main\n    baseSha: ' + f.shas[2], 'ci\n    baseRef: main\n    baseSha: ' + 'a'.repeat(40)));
  const s = loadSuite(f.file), out = join(f.w, 'out'), calls: any[] = [];
  git(join(f.w, 'seed'), ['commit', '--allow-empty', '-qm', 'moved']); git(join(f.w, 'seed'), ['push', '-q', f.bare, 'main']); // baseRef moves after the pins were taken
  const invoke = (i: any) => {
    const remote = git(f.bare, ['branch', '--list', i.branch]);
    calls.push({ i, remote, head: git(i.cwd, ['rev-parse', 'HEAD']), parent: git(i.cwd, ['rev-parse', 'HEAD^']), files: git(i.cwd, ['diff', '--name-only', 'HEAD^', 'HEAD']), cfg: readFileSync(join(i.cwd, 'daylight.yaml'), 'utf8'), tree: git(i.cwd, ['rev-parse', 'HEAD^{tree}']) });
    append(auditFile(i.cwd, i.run), { kind: 'x_usage', phase: 'generate', model: 'm', cost_usd: 1.5 }, i.run);
    if (i.branch.includes('/small/base')) { writeFileSync(i.summaryFile, JSON.stringify({ result: { ok: true, stage: 'review-ready' }, totals: { seconds: 7 }, touchpoints: 1 })); put(i.cwd, '.daylight/handoff.json', JSON.stringify({ run: i.run, headSha: calls.at(-1).head, prUrl: 'u', evidence: FULL_EV })); }
    else if (i.branch.includes('/small/cand')) writeFileSync(i.summaryFile, JSON.stringify({ result: { ok: true, stage: 'review-ready' }, totals: { seconds: 7 } })); // no handoff file: not success
    else writeFileSync(i.summaryFile, JSON.stringify({ result: { ok: false, stage: 'ci', msg: 'CI red' }, totals: { seconds: 9, unmetered_calls: 1 } }));
    return { status: 0 };
  };
  const r = await runMatrix(s, gitRunner({ repo: s.repo, out, invoke }));
  assert.equal(calls.length, 4); // the two 'ci' trials never reach a run: unfetchable baseSha
  assert.ok(calls.every((c) => c.remote.includes('bench/pilot/')), 'pushed before the run'); assert.equal(git(f.bare, ['branch', '--list', 'bench/*']), '', 'deleted afterwards');
  const [sb, sc] = calls; assert.equal(sb.parent, f.shas[0]); assert.equal(sb.files, 'daylight.yaml'); assert.equal(sc.files, 'daylight.yaml'); assert.match(sb.cfg, /task: 3/); assert.match(sc.cfg, /task: 2/); assert.equal(sb.parent, sc.parent);
  const ci = r.trials.filter((t) => t.case === 'ci'); assert.equal(ci.length, 2); assert.ok(ci.every((t) => t.status === 'launch_failure' && /not fetchable/.test(t.reason!)));
  const row = (c: string, v: string) => r.trials.find((t) => t.case === c && t.variant === v)!;
  assert.equal(row('small', 'base').reviewReady, true); assert.equal(row('small', 'base').configCommit, sb.head); assert.equal(row('small', 'base').costUsd, 1.5); assert.equal(row('small', 'base').seconds, 7); assert.equal(row('small', 'base').touchpoints, 1);
  assert.equal(row('small', 'cand').reviewReady, false); assert.equal(row('multi', 'base').reviewReady, false); assert.match(row('multi', 'base').reason!, /CI red/); assert.equal(row('multi', 'base').metered, false);
  assert.equal(r.arms[0].costPerSuccess, null); // the multi trial was not fully metered
  const g = fixture({ wf: WF }); const s2 = loadSuite(g.file); const r2 = await runMatrix(s2, gitRunner({ repo: s2.repo, out: join(g.w, 'o'), invoke: () => { throw new Error('must not run'); } }));
  assert.ok(r2.trials.every((t) => t.status === 'launch_failure' && /bench\/\*\*/.test(t.reason!)));
});

test('benchmark run writes a validated comparison.json and comparison.md; a bad suite fails the CLI', async () => {
  const f = fixture(), out = join(f.w, 'o');
  const r = await benchmarkRun(f.file, out, (i) => { writeFileSync(i.summaryFile, JSON.stringify({ result: { ok: false, stage: 'start', msg: 'x' } })); return { status: 1 }; });
  assert.deepEqual(validateReport(JSON.parse(readFileSync(join(out, 'comparison.json'), 'utf8'))), []); assert.equal(r.scheduled, 6);
  assert.match(readFileSync(join(out, 'comparison.md'), 'utf8'), /review-ready \/ scheduled \| 0\/3 \| 0\/3/); assert.ok(!existsSync(join(out, 'trials', 'x')));
  assert.notEqual(validateReport({ ...r, trials: r.trials.slice(1) }).length, 0);
  assert.equal(cli(['benchmark', 'run'], { cwd: f.w }).code, 1);
  writeFileSync(f.file, 'repo: x\n'); const c = cli(['benchmark', 'run', '--suite', f.file, '--out', out], { cwd: f.w }); assert.equal(c.code, 1); assert.match(c.err, /suite invalid/);
});

test('suite validation: case id must be a non-empty string; checks must be string arrays matched as whole ids; branch names must be valid refs', () => {
  const f = fixture(), ok = readFileSync(f.file, 'utf8'), bad = (text: string, re: RegExp) => { writeFileSync(f.file, text); assert.throws(() => loadSuite(f.file), re); };
  bad(ok.replace('  - id: ci\n    baseRef: main\n', '  - baseRef: main\n'), /case id must be a non-empty string/);
  bad(ok.replace(/id: ci\n/, 'id: 7\n'), /case id must be a non-empty string/);
  bad(ok.replace('acceptanceChecks: [AC-1], requiredChecks: [test]', 'acceptanceChecks: AC-1, requiredChecks: [test]'), /acceptanceChecks must be an array of strings/);
  bad(ok.replace('requiredChecks: [test]', 'requiredChecks: [1]'), /requiredChecks must be an array of strings/);
  put(f.w, 'inputs/ci.md', '# ci\n- **AC-10** works.\n'); bad(ok, /acceptance check AC-1 is not in/);
  put(f.w, 'inputs/ci.md', '# ci\n- **AC-1** works.\n'); writeFileSync(f.file, ok); assert.equal(loadSuite(f.file).cases.length, 3);
  put(f.w, 'inputs/ci.md', '# ci\n- (AC-1): works.\n'); assert.equal(loadSuite(f.file).cases.length, 3);
  put(f.w, 'inputs/ci.md', '# ci\n- **XAC-1** and AC-1-x.\n'); bad(ok, /acceptance check AC-1 is not in/);
  put(f.w, 'inputs/ci.md', '# ci\n- **AC-1** works.\n'); bad(ok.replace('id: ci\n', 'id: ci.lock\n'), /branch name/);
  bad(ok.replace('name: pilot', 'name: a..b'), /branch name/);
});

test('trial directories cannot collide for ids that differ only where a dash used to join them', () => {
  const s = loadSuite(fixture().file), mk = (c: string, v: string, rep = 1) => ({ suite: 'p', case: { ...s.cases[0], id: c }, variant: { ...s.variants[0], name: v }, rep, branch: 'x', run: 'r' }) as any;
  const dirs = [mk('a-b', 'c'), mk('a', 'b-c'), mk('a', 'b', 1), mk('a.b', 'c'), mk('a', 'b-c', 2)].map((t) => trialDir('/o', t));
  assert.equal(new Set(dirs).size, dirs.length);
});

test('workflow check: every workflow that defines a required check job must trigger on bench/**', () => {
  const w = tmp(), job = (n: string) => 'jobs:\n  ' + n + ':\n    runs-on: x\n';
  put(w, '.github/workflows/good.yml', WF_OK.replace('jobs: {}\n', job('test'))); put(w, '.github/workflows/bad.yml', WF.replace('jobs: {}\n', job('test')));
  assert.match(workflowsTrigger(w, ['test'])!, /bad\.yml.*bench\/\*\*/);
  put(w, '.github/workflows/bad.yml', WF.replace('jobs: {}\n', job('lint'))); assert.equal(workflowsTrigger(w, ['test']), null, 'bad.yml has no job for the required check: only good.yml is relevant');
  assert.match(workflowsTrigger(w, ['lint'])!, /bad\.yml/);
  put(w, '.github/workflows/bad.yml', WF.replace('jobs: {}\n', 'jobs:\n  j:\n    name: test\n    runs-on: x\n'));
  assert.match(workflowsTrigger(w, ['test'])!, /bad\.yml/, 'a job matches by display name too');
  const v = tmp(); put(v, '.github/workflows/a.yml', WF); put(v, '.github/workflows/b.yml', WF_OK); assert.match(workflowsTrigger(v, ['test'])!, /a\.yml/, 'no workflow defines the check: all must trigger');
  const o = tmp(); put(o, '.github/workflows/p.yml', 'on: push\n' + job('test')); assert.match(workflowsTrigger(o, ['test'])!, /p\.yml/);
});

test('a runner that throws is a launch failure on this host: still comparable, never claims metered', async () => {
  const s = loadSuite(fixture().file);
  const r = await runMatrix(s, async (t) => { if (t.case.id === 'ci') throw new Error('boom'); return res(t, { runner: runnerIdentity() }); });
  assert.equal(r.comparable, true); const row = r.trials.find((x) => x.case === 'ci')!; assert.equal(row.runner, runnerIdentity()); assert.equal(row.metered, false);
  assert.ok(r.arms.every((a) => a.metered === false && a.costPerSuccess === null));
});

test('validateReport rejects winners without evidence and fields renderMarkdown would crash on', async () => {
  const s = loadSuite(fixture().file), id = runnerIdentity();
  const mk = (n: number, o: any = {}) => runMatrix(s, async (t) => res(t, { runner: id, reviewReady: t.variant.name === 'cand' && s.cases.findIndex((c) => c.id === t.case.id) < n }), o);
  const win = await mk(3); assert.equal(win.winner.name, 'cand'); assert.deepEqual(validateReport(JSON.parse(JSON.stringify(win))), []);
  const clone = (f: (r: any) => void) => { const r = JSON.parse(JSON.stringify(win)); f(r); return validateReport(r); };
  assert.match(clone((r) => { r.mode = 'stubbed'; }).join(), /winner/); assert.match(clone((r) => { r.comparable = false; }).join(), /winner/);
  assert.match(clone((r) => { r.arms[1].reviewReady = 1; }).join(), /winner/); assert.match(clone((r) => { r.winner.name = 'nope'; }).join(), /winner/);
  assert.deepEqual(validateReport(JSON.parse(JSON.stringify(await mk(1)))), []);
  for (const k of ['totalKnownCostUsd', 'failedElapsedSeconds', 'unpricedCalls', 'launchFailures', 'failures', 'humanTouchpoints']) assert.match(clone((r) => { r.arms[0][k] = '1'; }).join(), new RegExp(k), k);
  for (const k of ['handoffSecondsMean', 'costPerSuccess']) { assert.match(clone((r) => { r.arms[0][k] = 'x'; }).join(), new RegExp(k), k); assert.deepEqual(clone((r) => { r.arms[0][k] = null; }), []); }
  assert.match(clone((r) => { r.winner = { name: null }; }).join(), /winner/); assert.match(clone((r) => { r.trials[0] = null; }).join(), /trial/);
});

test('live runs below three repetitions are flagged as below the pilot minimum', async () => {
  const run = (reps: number, stubbed: boolean) => { const s = loadSuite(fixture({ reps }).file); return runMatrix(s, async (t) => res(t), { stubbed }); };
  assert.equal((await run(2, false)).belowLivePilotMinimum, true); assert.equal((await run(3, false)).belowLivePilotMinimum, false); assert.equal((await run(1, true)).belowLivePilotMinimum, false);
});

test('a variant that enables handoff scoring is rejected', () => {
  const f = fixture(); put(f.w, 'b.yaml', CFG(3) + 'scoring:\n  handoff_enabled: true\n'); assert.throws(() => loadSuite(f.file), /scoring\.handoff_enabled must be false/);
});

test('git trial: success needs this run\'s handoff with every evidence key non-empty; child env drops the audit root; evidence is kept; cleanup failure is recorded', async () => {
  const f = fixture(), s = loadSuite(f.file), tr = schedule(s)[0];
  const once = async (write: (i: any) => void, o: string) => gitRunner({ repo: s.repo, out: join(f.w, o), invoke: (i) => { writeFileSync(i.summaryFile, JSON.stringify({ result: { ok: true, stage: 'review-ready' }, totals: { seconds: 3 } })); write(i); return { status: 0 }; } })(tr);
  const ho = (i: any, over: any = {}) => put(i.cwd, '.daylight/handoff.json', JSON.stringify({ run: i.run, headSha: 'h', prUrl: 'u', evidence: FULL_EV, ...over }));
  assert.equal((await once((i) => ho(i), 'good')).reviewReady, true);
  assert.equal((await once((i) => ho(i, { run: 'someone-else' }), 'other')).reviewReady, false);
  for (const k of Object.keys(FULL_EV)) { assert.equal((await once((i) => ho(i, { evidence: { ...FULL_EV, [k]: undefined } }), 'm-' + k)).reviewReady, false, 'missing ' + k); assert.equal((await once((i) => ho(i, { evidence: { ...FULL_EV, [k]: [] } }), 'e-' + k)).reviewReady, false, 'empty ' + k); }
  assert.equal((await once((i) => ho(i, { evidence: { ...FULL_EV, ci: 'x' } }), 'str')).reviewReady, false);
  assert.equal(childEnv({ DAYLIGHT_AUDIT_ROOT: '/x', KEEP: '1' }, 'r1').DAYLIGHT_AUDIT_ROOT, undefined); assert.equal(childEnv({ KEEP: '1' }, 'r1').DAYLIGHT_RUN, 'r1');
  const kept = await once((i) => { ho(i); append(auditFile(i.cwd, i.run), { kind: 'x_usage', phase: 'g', model: 'm', cost_usd: 2 }, i.run); }, 'kept'), td = trialDir(join(f.w, 'kept'), tr);
  assert.equal(kept.costUsd, 2); assert.equal(kept.cleanupWarning, undefined); assert.ok(existsSync(join(td, 'handoff.json'))); assert.ok(existsSync(join(td, 'audit.jsonl')));
  const warned = await once((i) => { ho(i); git(f.bare, ['branch', '-D', i.branch]); }, 'warn'); assert.match(warned.cleanupWarning!, /could not delete/);
});
