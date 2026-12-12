// The opt-in review-ready workflow (--handoff pr): required checks, gate policy, PR decisions and the handoff file.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { events, tmp } from './helpers.ts';
import { fixture, remoteFixture, sh } from './pipelinelib.ts';
import { decide, prSatisfied } from '../src/gate.ts';
import { handoffEvidence } from '../src/pipeline.ts';

const ci = (d: string) => events(d, 'e1').filter((e) => e.kind === 'x_ci');
const states = (d: string) => ci(d).map((e) => e.state);
const rev = (d: string, ref: string) => sh(d, 'git rev-parse ' + ref).stdout.trim();
const show = (r: any) => JSON.stringify(r.res) + '\n' + r.err.slice(-2000);
const req = (y: string) => y.replace('ci: {', 'ci: { required_checks: [test],');
const HO = ['--handoff', 'pr'];
const handoff = (d: string) => JSON.parse(readFileSync(join(d, '.daylight/handoff.json'), 'utf8'));
const ok = (name: string, conclusion: string | null) => ({ name, conclusion });
const noMerge = (f: ReturnType<typeof remoteFixture>) => {
  assert.doesNotMatch(f.ghLog(), /pr merge/);
  assert.ok(!events(f.d, 'e1').some((e) => e.kind === 'x_deploy_result' || (e.kind === 'phase' && (e.name === 'merge' || e.name === 'deploy'))));
};

test('green required checks: review-ready, handoff.json binds the verified head, nothing merges or deploys', () => {
  const f = remoteFixture(['green'], req); const init = rev(f.bare, 'main');
  const r = f.run(HO); assert.equal(r.code, 0, show(r)); assert.equal(r.res.stage, 'review-ready', show(r));
  const h = handoff(f.d), head = rev(f.bare, 'daylight/run-e1');
  assert.equal(h.headSha, head); assert.equal(h.headSha, rev(f.d, 'daylight/run-e1'));
  assert.equal(h.headSha, ci(f.d).find((e) => e.state === 'green').head);
  assert.equal(h.run, 'e1'); assert.equal(h.prUrl, 'https://github.com/o/r/pull/1'); assert.equal(h.baseSha, init); assert.deepEqual(h.requiredChecks, ['test']);
  const ids = new Set(events(f.d, 'e1').map((e) => e.id));
  for (const k of ['tests', 'trace', 'judge', 'codeReview', 'securityReview', 'ci']) { assert.ok(h.evidence[k].length > 0, k); for (const id of h.evidence[k]) assert.ok(ids.has(id), k + ' ' + id); }
  assert.equal(events(f.d, 'e1').filter((e) => e.kind === 'x_review_ready').length, 1);
  assert.equal(events(f.d, 'e1').find((e) => e.kind === 'x_review_ready').head, head);
  noMerge(f); assert.equal(rev(f.bare, 'main'), init);
});

test('unrelated red checks are ignored; a required check that is not a success stops the pilot', () => {
  const g = remoteFixture([[ok('test', 'SUCCESS'), ok('lint', 'FAILURE')]], req);
  assert.equal(g.run(HO).res.stage, 'review-ready');
  for (const [name, rollup, state] of [
    ['pending', [ok('test', null), ok('lint', 'SUCCESS')], 'timeout'], ['skipped', [ok('test', 'SKIPPED'), ok('lint', 'SUCCESS')], 'missing'],
    ['neutral', [ok('test', 'NEUTRAL'), ok('lint', 'SUCCESS')], 'missing'], ['absent', [ok('lint', 'SUCCESS'), ok('build', 'SUCCESS')], 'missing'],
    ['duplicate skipped', [ok('test', 'SUCCESS'), ok('test', 'SKIPPED')], 'missing'],
  ] as const) {
    const f = remoteFixture([rollup as any], (y) => req(name === 'pending' ? y.replace('ci: {', 'ci: { timeout_s: 0,') : y));
    const r = f.run(HO);
    assert.equal(r.res.stage, 'ci', name + show(r)); assert.equal(ci(f.d).at(-1).state, state, name);
    assert.ok(!existsSync(join(f.d, '.daylight/handoff.json')), name); noMerge(f);
  }
});

test('a duplicate-named required check with one failure is red', () => {
  const f = remoteFixture([[ok('test', 'SUCCESS'), ok('test', 'FAILURE')], 'green'], req);
  const r = f.run(HO); assert.equal(r.res.stage, 'review-ready', show(r));
  assert.deepEqual(states(f.d), ['red', 'green']);
});

test('medium tier: review-ready needs no human, but the delivery workflow still waits for one', () => {
  const medium = (y: string) => req(y).replace('human_after_agent: false', 'human_after_agent: true') + 'tiers:\n  rules:\n    - { tier: medium, paths: ["src/**"] }\n';
  const f = remoteFixture(['green'], medium);
  const r = f.run(HO); assert.equal(r.res.stage, 'review-ready', show(r));
  const d = remoteFixture(['green'], medium); assert.equal(d.run().res.stage, 'gate2');
});

test('a degraded-evaluator-only approval still blocks the handoff policy; the tier requirement alone does not', () => {
  const d = tmp(); process.env.DAYLIGHT_RUN = 'g1';
  const cfg = { gates: { pr: { human_required: false, human_after_agent: true } } };
  decide(d, 'pr', { decision: 'approve', source: 'agent', dir: d, cap: 2, head: 'h1', degraded: true });
  assert.equal(prSatisfied(d, cfg, 'low', 'h1', true).ok, false);
  decide(d, 'pr', { decision: 'approve', source: 'agent', dir: d, cap: 2, head: 'h2' });
  assert.equal(prSatisfied(d, cfg, 'medium', 'h2').ok, false);
  assert.equal(prSatisfied(d, cfg, 'high', 'h2', true).ok, true);
});

test('a failed review stops the handoff before any head is published', () => {
  const f = remoteFixture(['green'], req); const r = f.run(HO, 'e1', { STUB_REVIEW_FAIL: 'full' });
  assert.equal(r.res.stage, 'review', show(r)); assert.ok(!existsSync(join(f.d, '.daylight/handoff.json')));
  assert.doesNotMatch(f.ghLog(), /pr create/);
});

test('red then green: one repair, the handoff names the repaired head', () => {
  const f = remoteFixture(['red', 'green'], req); const r = f.run(HO);
  assert.equal(r.res.stage, 'review-ready', show(r));
  assert.equal(handoff(f.d).headSha, rev(f.bare, 'daylight/run-e1'));
  assert.ok(f.count('generator:fix1') > 0); assert.equal(f.count('generator:fix2'), 0);
  assert.equal(events(f.d, 'e1').filter((e) => e.kind === 'x_review_ready').length, 1);
});

test('two red heads stop after one repair; ci.max_rounds 1 allows no repair', () => {
  const f = remoteFixture(['red', 'red'], req); const r = f.run(HO);
  assert.equal(r.res.stage, 'ci', show(r)); assert.match(r.res.msg, /2 red heads/);
  assert.ok(f.count('generator:fix1') > 0); assert.equal(f.count('generator:fix2'), 0); assert.ok(!existsSync(join(f.d, '.daylight/handoff.json')));
  const g = remoteFixture(['red', 'green'], (y) => req(y).replace('ci: {', 'ci: { max_rounds: 1,')); const s = g.run(HO);
  assert.equal(s.res.stage, 'ci', show(s)); assert.deepEqual(states(g.d), ['red']); assert.equal(g.count('generator:fix1'), 0);
});

test('no remote or no required checks: the handoff is refused before any paid work', () => {
  const f = fixture(); const r = f.run(HO);
  assert.equal(r.res.stage, 'start', show(r)); assert.match(r.res.msg, /remote/); assert.equal(f.count('design'), 0);
  assert.ok(!existsSync(join(f.d, '.daylight/run-state.json')));
  const g = remoteFixture(['green']); const s = g.run(HO);
  assert.equal(s.res.stage, 'start', show(s)); assert.match(s.res.msg, /required_checks/); assert.equal(g.count('design'), 0);
  assert.equal(g.run(['--handoff', 'bogus']).code, 1);
});

const ESC = (y: string) => req(y).replace('  design: 2', '  design: 1'); // one rejection escalates Gate 2 to a person
const FIND = { STUB_FINDING: '1' };
const evOf = (d: string) => events(d, 'e1');
const idx = (evs: any[], fn: (e: any) => boolean) => evs.findIndex(fn);

test('approve pr is refused, even forced; gate decide pr is refused; a plain reject pr from an escalated gate records and resumes into a fix round', () => {
  const f = remoteFixture(['green'], ESC);
  const r = f.run(HO, 'e1', FIND); assert.equal(r.res.stage, 'gate2', show(r)); assert.match(r.res.msg, /escalated/);
  const req2 = readFileSync(join(f.d, '.daylight/gate-request.md'), 'utf8');
  assert.match(req2, /reject pr/); assert.doesNotMatch(req2, /approve pr/);
  const head = rev(f.d, 'HEAD'), main = rev(f.bare, 'main');
  for (const args of [['approve', 'pr'], ['approve', 'pr', '--force']]) { const a = f.dl(args); assert.equal(a.code, 1, a.out + a.err); assert.match(a.out, /handoff/); }
  const g = f.dl(['gate', 'decide', 'pr', '--decision', 'approve', '--head', head]); assert.equal(g.code, 1, g.out + g.err); assert.match(g.err, /handoff/);
  const rj = f.dl(['reject', 'pr', '--feedback', 'rename v to value', '--no-resume']); assert.equal(rj.code, 0, rj.out + rj.err); // no --force: the run is waiting at Gate 2
  assert.deepEqual(JSON.parse(rj.out).steps, ['decide: pr rejected']);
  const again = f.run(['--resume'], 'e1', FIND);
  assert.ok(evOf(f.d).some((e) => e.kind === 'x_human_fix' && e.head === head && /rename v to value/.test(String(e.feedback))));
  assert.equal(again.res.stage, 'gate2', show(again)); // the stubbed reviewer still reports its finding, so Gate 2 escalates again
  assert.ok(!existsSync(join(f.d, '.daylight/handoff.json')));
  noMerge(f); assert.equal(rev(f.bare, 'main'), main);
});

test('--handoff pr with gates.pr.human_required is refused at start, before any paid work', () => {
  const f = remoteFixture(['green'], (y) => req(y).replace('human_after_agent: false', 'human_required: true'));
  const r = f.run(HO); assert.equal(r.res.stage, 'start', show(r)); assert.match(r.res.msg, /human_required/); assert.match(r.res.msg, /branch protection/);
  assert.equal(f.count('design'), 0); assert.ok(!existsSync(join(f.d, '.daylight/run-state.json')));
  assert.doesNotMatch(f.ghLog(), /pr create/);
});

test('reject pr --force after review-ready withdraws the handoff and the resume runs a human fix round instead of revalidating', () => {
  const f = remoteFixture(['green'], req); const main = rev(f.bare, 'main');
  assert.equal(f.run(HO).res.stage, 'review-ready'); const first = handoff(f.d).headSha;
  const rj = f.dl(['reject', 'pr', '--force', '--feedback', 'rename v to value', '--no-resume']); assert.equal(rj.code, 0, rj.out + rj.err);
  assert.ok(!existsSync(join(f.d, '.daylight/handoff.json')));
  assert.equal(evOf(f.d).filter((e) => e.kind === 'x_handoff_withdrawn').length, 1);
  const r = f.run(['--resume']); assert.equal(r.res.stage, 'review-ready', show(r)); assert.doesNotMatch(r.res.msg, /revalidated/);
  const hf = evOf(f.d).filter((e) => e.kind === 'x_human_fix'); assert.equal(hf.length, 1); assert.equal(hf[0].head, first); assert.match(hf[0].feedback, /rename v to value/);
  assert.ok(f.count('generator:fix1') > 0);
  const h = handoff(f.d); assert.notEqual(h.headSha, first); assert.equal(h.headSha, rev(f.bare, 'daylight/run-e1'));
  assert.deepEqual(evOf(f.d).filter((e) => e.kind === 'x_review_ready').map((e) => e.head), [first, h.headSha]);
  noMerge(f); assert.equal(rev(f.bare, 'main'), main);
});

test('high tier handoff: the approver reads a pr-body.md written for this head before any PR exists', () => {
  const f = remoteFixture(['green'], (y) => req(y) + 'tiers:\n  rules:\n    - { tier: high, paths: ["src/**"] }\n');
  const r = f.run(HO); assert.equal(r.res.stage, 'review-ready', show(r)); assert.equal(f.count('gate2'), 1);
  const snap = join(f.aux, 'calls.log.gate2body'); assert.ok(existsSync(snap), 'the body existed when the approver ran');
  const body = readFileSync(snap, 'utf8'); assert.match(body, /## Traceability matrix/); assert.match(body, /Daylight-Run: e1/);
  const evs = evOf(f.d); assert.ok(idx(evs, (e) => e.kind === 'x_gate2_eval') < idx(evs, (e) => e.kind === 'x_pr'));
});

test('Gate 2 runs before the first PR is published; a blocking finding is fixed first', () => {
  const f = remoteFixture(['green'], req); const r = f.run(HO, 'e1', FIND); assert.equal(r.res.stage, 'review-ready', show(r));
  const evs = evOf(f.d), g2 = idx(evs, (e) => e.kind === 'x_gate2_eval'), pr = idx(evs, (e) => e.kind === 'x_pr');
  assert.ok(g2 >= 0 && pr > g2, 'x_gate2_eval at ' + g2 + ', x_pr at ' + pr);
  assert.equal(evs[g2].decision, 'reject'); assert.ok(evs[g2].blocking > 0);
  assert.ok(!evs.slice(0, g2).some((e) => e.kind === 'x_pr' || e.kind === 'x_ci'));
  assert.ok(evs.filter((e) => e.kind === 'x_gate2_eval').at(-1).decision === 'approve');
  assert.ok(idx(evs, (e) => e.kind === 'x_findings_addressed') < pr);
});

test('ci.max_rounds 3 still stops a handoff at two red heads', () => {
  const f = remoteFixture(['red', 'red', 'green'], (y) => req(y).replace('ci: {', 'ci: { max_rounds: 3,')); const r = f.run(HO);
  assert.equal(r.res.stage, 'ci', show(r)); assert.match(r.res.msg, /2 red heads/); assert.deepEqual(states(f.d), ['red', 'red']);
  assert.equal(f.count('generator:fix2'), 0); assert.ok(!existsSync(join(f.d, '.daylight/handoff.json')));
});

/** Walks a review's range back through fix-diff reviews of the same kind to the base. */
const chains = (evs: any[], kind: string, id: string, base: string): boolean => {
  const e = evs.find((x) => x.id === id); if (!e || e.review !== kind) return false;
  const from = String(e.range).split('..')[0]; if (from === base) return true;
  const prev = evs.find((x) => (x.kind === 'x_review' || x.kind === 'x_review_skipped') && x.review === kind && String(x.range).endsWith('..' + from));
  return !!prev && chains(evs, kind, prev.id, base);
};
test('every evidence id resolves to the right event for the published head, also after a repair', () => {
  const f = remoteFixture(['red', 'green'], req); const r = f.run(HO); assert.equal(r.res.stage, 'review-ready', show(r));
  const h = handoff(f.d), evs = evOf(f.d), by = (id: string) => evs.find((e) => e.id === id);
  const first = evs.find((e) => e.kind === 'x_ci' && e.state === 'red').head; assert.notEqual(first, h.headSha, 'the repair moved the head');
  for (const [k, st] of [['tests', 'sensors'], ['trace', 'trace'], ['judge', 'judge']] as const) {
    assert.equal(h.evidence[k].length, 1, k); const e = by(h.evidence[k][0]);
    assert.equal(e.kind, 'x_check', k); assert.equal(e.stage, st, k); assert.equal(e.ok, true, k); assert.equal(e.head, h.headSha, k);
  }
  const ci = by(h.evidence.ci[0]); assert.equal(ci.kind, 'x_ci'); assert.equal(ci.state, 'green'); assert.equal(ci.head, h.headSha);
  for (const [k, kind] of [['codeReview', 'code-review'], ['securityReview', 'security-review']] as const) {
    const e = by(h.evidence[k][0]); assert.equal(e.kind, 'x_review', k); assert.ok(String(e.range).endsWith('..' + h.headSha), k);
    assert.ok(chains(evs, kind, e.id, h.baseSha), k + ' chains to the base');
  }
});

test('a fresh run with a new DAYLIGHT_RUN withdraws an existing handoff.json before doing anything else', () => {
  const f = remoteFixture(['green'], req); assert.equal(f.run(HO).res.stage, 'review-ready'); assert.ok(existsSync(join(f.d, '.daylight/handoff.json')));
  const r = f.run(HO, 'e2', { STUB_REVIEW_FAIL: 'full' }); assert.equal(r.res.stage, 'review', show(r));
  assert.ok(!existsSync(join(f.d, '.daylight/handoff.json')));
  const w = events(f.d, 'e2').filter((e) => e.kind === 'x_handoff_withdrawn'); assert.ok(w.length >= 1); assert.match(w[0].reason, /new run started/);
});

test('a repeat resume at the same head, with the handoff file gone, rechecks and emits one readiness event', () => {
  const f = remoteFixture(['green'], req); assert.equal(f.run(HO).res.stage, 'review-ready'); const saved = handoff(f.d);
  sh(f.d, 'rm .daylight/handoff.json');
  const r = f.run(['--resume']); assert.equal(r.res.stage, 'review-ready', show(r));
  assert.equal(handoff(f.d).headSha, saved.headSha);
  assert.equal(evOf(f.d).filter((e) => e.kind === 'x_review_ready').length, 1);
  assert.ok(evOf(f.d).filter((e) => e.kind === 'x_check' && e.ok === true && e.stage === 'judge' && e.head === saved.headSha).length >= 2);
});

test('resume after a manual commit withdraws the stale handoff before checking the new head, then publishes it', () => {
  const f = remoteFixture(['green'], req); assert.equal(f.run(HO).res.stage, 'review-ready'); const first = handoff(f.d).headSha;
  sh(f.d, 'echo "export const z = 1;" >> src/a/t1.ts && git add -A && git -c user.name=h -c user.email=h@h commit -qm "by hand" && git push -q origin daylight/run-e1');
  const r = f.run(['--resume']); assert.equal(r.res.stage, 'review-ready', show(r)); assert.doesNotMatch(r.res.msg, /revalidated/);
  const evs = evOf(f.d), w = idx(evs, (e) => e.kind === 'x_handoff_withdrawn');
  assert.ok(w >= 0); assert.ok(w < idx(evs.slice(w), (e) => e.kind === 'x_check') + w, 'withdrawn before the first check of the new head');
  assert.ok(!evs.slice(0, w).some((e) => e.kind === 'x_check' && e.head && e.head !== first), 'no check of another head ran while the old handoff stood');
  const h = handoff(f.d); assert.notEqual(h.headSha, first); assert.equal(h.headSha, rev(f.d, 'HEAD'));
  assert.deepEqual(evs.filter((e) => e.kind === 'x_review_ready').map((e) => e.head), [first, h.headSha]);
});

test('resume after the pull request closes revalidates only PR state and checks, then withdraws the handoff', () => {
  const f = remoteFixture(['green'], req); assert.equal(f.run(HO).res.stage, 'review-ready');
  const checks = () => evOf(f.d).filter((e) => e.kind === 'x_check').length;
  const n = checks(); assert.equal(f.run(['--resume']).res.stage, 'review-ready'); assert.equal(checks(), n, 'revalidation reran no local check');
  sh(f.ghAux, 'rm pr-open');
  const r = f.run(['--resume']); assert.equal(r.res.stage, 'ci', show(r)); assert.match(r.res.msg, /not open/);
  assert.ok(!existsSync(join(f.d, '.daylight/handoff.json')));
  assert.equal(evOf(f.d).filter((e) => e.kind === 'x_handoff_withdrawn').length, 1); assert.equal(checks(), n);
});

test('revalidation applies only when the recorded head is the resumed head', () => {
  const f = remoteFixture(['green'], req); assert.equal(f.run(HO).res.stage, 'review-ready');
  const p = join(f.d, '.daylight/handoff.json'), h = handoff(f.d), real = h.headSha;
  writeFileSync(p, JSON.stringify({ ...h, headSha: 'deadbeef'.repeat(5) }));
  const r = f.run(['--resume']); assert.equal(r.res.stage, 'review-ready', show(r)); assert.doesNotMatch(r.res.msg, /revalidated/);
  assert.equal(handoff(f.d).headSha, real);
});

test('resume: the same head revalidates the PR and checks only; a failure withdraws the handoff', () => {
  const f = remoteFixture(['green'], req);
  assert.equal(f.run(HO).res.stage, 'review-ready');
  const before = f.count('generator'), saved = readFileSync(join(f.d, '.daylight/handoff.json'), 'utf8');
  const again = f.run(['--resume']); assert.equal(again.res.stage, 'review-ready', show(again));
  assert.equal(readFileSync(join(f.d, '.daylight/handoff.json'), 'utf8'), saved);
  assert.equal(events(f.d, 'e1').filter((e) => e.kind === 'x_review_ready').length, 1); assert.equal(f.count('generator'), before);
  const cf = join(f.ghAux, 'ci.json'), s = JSON.parse(readFileSync(cf, 'utf8')); for (const k of Object.keys(s.heads)) s.heads[k] = 'red'; writeFileSync(cf, JSON.stringify(s));
  const bad = f.run(['--resume']); assert.equal(bad.res.stage, 'ci', show(bad));
  assert.ok(!existsSync(join(f.d, '.daylight/handoff.json')));
  assert.equal(events(f.d, 'e1').filter((e) => e.kind === 'x_handoff_withdrawn').length, 1);
});

test('resume after a manual commit that then fails withdraws the stale handoff', () => {
  const f = remoteFixture(['green', 'red', 'red'], req);
  assert.equal(f.run(HO).res.stage, 'review-ready');
  sh(f.d, 'echo "export const z = 1;" >> src/a/t1.ts && git add -A && git -c user.name=h -c user.email=h@h commit -qm "by hand" && git push -q origin daylight/run-e1');
  const r = f.run(['--resume']); assert.equal(r.res.stage, 'ci', show(r));
  assert.ok(!existsSync(join(f.d, '.daylight/handoff.json')));
  assert.ok(events(f.d, 'e1').some((e) => e.kind === 'x_handoff_withdrawn'));
});

test('the workflow is saved in run state: a conflicting mode on resume fails', () => {
  const f = remoteFixture(['green'], req);
  assert.equal(f.run([...HO, '--stop-after', 'design']).res.stage, 'design');
  assert.equal(JSON.parse(readFileSync(join(f.d, '.daylight/run-state.json'), 'utf8')).handoff, 'pr');
  const r = f.run(['--resume', '--handoff', 'delivery']); assert.equal(r.res.stage, 'start', show(r)); assert.match(r.res.msg, /recorded workflow/);
  const g = fixture(); assert.equal(g.run(['--stop-after', 'design']).res.stage, 'design');
  const s = g.run(['--resume', ...HO]); assert.equal(s.res.stage, 'start', show(s)); assert.match(s.res.msg, /recorded workflow/);
});

const B = 'base0', H = 'head1';
const full = (evs: any[]) => [
  { id: 'a', kind: 'x_check', ok: true, stage: 'sensors', head: H }, { id: 'b', kind: 'x_check', ok: true, stage: 'trace', head: H }, { id: 'c', kind: 'x_check', ok: true, stage: 'judge', head: H },
  { id: 'd', kind: 'x_review', review: 'code-review', range: B + '..' + H }, { id: 'e', kind: 'x_review', review: 'security-review', range: B + '..' + H }, ...evs,
];
test('handoffEvidence: complete events give every kind and no gaps', () => {
  const r = handoffEvidence(full([]), H, B, 'ci1');
  assert.deepEqual(r.gaps, []); assert.deepEqual(r.evidence, { tests: ['a'], trace: ['b'], judge: ['c'], codeReview: ['d'], securityReview: ['e'], ci: ['ci1'] });
});
test('handoffEvidence: a check recorded for another head is ignored', () => {
  const evs = full([]).map((e) => (e.id === 'b' ? { ...e, head: 'other' } : e));
  const r = handoffEvidence(evs, H, B, 'ci1'); assert.deepEqual(r.gaps, ['trace']); assert.deepEqual(r.evidence.trace, []);
  assert.deepEqual(handoffEvidence(full([{ id: 'x', kind: 'x_check', ok: false, stage: 'trace', head: H }]), H, B, 'ci1').evidence.trace, ['b'], 'a failed check never counts, an earlier pass stays');
});
test('handoffEvidence: a fix-diff review counts only when it chains back to the base', () => {
  const fix = (from: string) => ({ id: 'f', kind: 'x_review', review: 'code-review', range: from + '..head2' });
  const chained = full([{ id: 'g', kind: 'x_review', review: 'security-review', range: H + '..head2' }, fix(H)]);
  assert.deepEqual(handoffEvidence(chained, 'head2', B, 'c').gaps, ['tests', 'trace', 'judge']);
  const ok = handoffEvidence(chained, 'head2', B, 'c').evidence; assert.deepEqual([ok.codeReview, ok.securityReview], [['f'], ['g']]);
  const broken = handoffEvidence(full([fix('unrelated')]), 'head2', B, 'c'); assert.deepEqual(broken.evidence.codeReview, []); assert.ok(broken.gaps.includes('codeReview'));
});
test('handoffEvidence: a missing kind is reported as a gap, including ci', () => {
  assert.deepEqual(handoffEvidence(full([]).filter((e) => e.id !== 'e'), H, B, 'ci1').gaps, ['securityReview']);
  assert.deepEqual(handoffEvidence(full([]), H, B, '').gaps, ['ci']);
  assert.deepEqual(handoffEvidence([], H, B, '').gaps, ['tests', 'trace', 'judge', 'codeReview', 'securityReview', 'ci']);
});

test('evidence gaps stop the run at stage handoff and publish nothing', () => {
  const f = remoteFixture(['green'], req); // the gh stub drops the security-review audit events just before the PR is read for the handoff
  const r = f.run(HO, 'e1', { STUB_DROP_REVIEW_EVIDENCE: '1' }); assert.equal(r.res.stage, 'handoff', show(r)); assert.match(r.res.msg, /evidence is incomplete.*: securityReview$/);
  assert.ok(!existsSync(join(f.d, '.daylight/handoff.json'))); assert.ok(!evOf(f.d).some((e) => e.kind === 'x_review_ready')); noMerge(f);
});

test('a pull request that is not open at publish stops at handoff with no handoff.json', () => {
  const f = remoteFixture(['green'], req); const r = f.run(HO, 'e1', { STUB_PR_STATE: 'CLOSED' });
  assert.equal(r.res.stage, 'handoff', show(r)); assert.match(r.res.msg, /not open/);
  assert.ok(!existsSync(join(f.d, '.daylight/handoff.json'))); assert.ok(!evOf(f.d).some((e) => e.kind === 'x_review_ready')); noMerge(f);
});

test('resume after the base branch moved does not revalidate; the run is verified again', () => {
  const f = remoteFixture(['green'], req); assert.equal(f.run(HO).res.stage, 'review-ready'); const first = handoff(f.d);
  sh(f.d, 'git update-ref refs/heads/main $(git -c user.name=h -c user.email=h@h commit-tree main^{tree} -p main -m moved) && git push -q origin main');
  const moved = rev(f.d, 'main'); assert.notEqual(moved, first.baseSha);
  const r = f.run(['--resume']); assert.equal(r.res.stage, 'review-ready', show(r)); assert.doesNotMatch(r.res.msg, /revalidated/);
  assert.ok(evOf(f.d).some((e) => e.kind === 'x_handoff_withdrawn' && /no longer matches/.test(e.reason)));
  assert.equal(handoff(f.d).headSha, first.headSha); assert.equal(handoff(f.d).baseSha, first.baseSha, 'the run still descends from its recorded base');
});

test('resume with a config naming different required checks re-verifies instead of revalidating', () => {
  const f = remoteFixture([[ok('test', 'SUCCESS'), ok('lint', 'SUCCESS')]], req); assert.equal(f.run(HO).res.stage, 'review-ready');
  assert.deepEqual(handoff(f.d).requiredChecks, ['test']);
  const alt = join(f.d, 'alt.yaml'); writeFileSync(alt, readFileSync(join(f.d, 'daylight.yaml'), 'utf8').replace('required_checks: [test]', 'required_checks: [test, lint]'));
  const n = f.count('judge'), r = f.run(['--resume', '--config', alt]); assert.equal(r.res.stage, 'review-ready', show(r)); assert.doesNotMatch(r.res.msg, /revalidated/);
  assert.deepEqual(handoff(f.d).requiredChecks, ['test', 'lint']); assert.ok(f.count('judge') > n, 'checks ran again');
});

test('a head withdrawn and then verified green again emits a second x_review_ready for the same head', () => {
  const f = remoteFixture(['green'], req); assert.equal(f.run(HO).res.stage, 'review-ready'); const head = handoff(f.d).headSha;
  const cf = join(f.ghAux, 'ci.json'), set = (st: string) => { const c = JSON.parse(readFileSync(cf, 'utf8')); for (const k of Object.keys(c.heads)) c.heads[k] = st; writeFileSync(cf, JSON.stringify(c)); };
  set('red'); assert.equal(f.run(['--resume']).res.stage, 'ci'); assert.ok(!existsSync(join(f.d, '.daylight/handoff.json')));
  set('green'); const r = f.run(['--resume']); assert.equal(r.res.stage, 'review-ready', show(r));
  const evs = evOf(f.d), seq = evs.filter((e) => e.kind === 'x_review_ready' || e.kind === 'x_handoff_withdrawn').map((e) => (e.kind === 'x_review_ready' ? 'ready:' + e.head : 'withdrawn'));
  assert.deepEqual(seq, ['ready:' + head, 'withdrawn', 'ready:' + head]);
});

test('a closed pull request on a resumed handoff run stops for a human instead of opening a second one', () => {
  const f = remoteFixture(['green'], req); assert.equal(f.run(HO).res.stage, 'review-ready');
  sh(f.d, 'echo "export const z = 1;" >> src/a/t1.ts && git add -A && git -c user.name=h -c user.email=h@h commit -qm "by hand" && git push -q origin daylight/run-e1');
  const creates = () => f.ghLog().split('\n').filter((l) => l.startsWith('pr create')).length;
  const r = f.run(['--resume'], 'e1', { STUB_PR_STATE: 'CLOSED' });
  assert.equal(r.res.stage, 'pr', show(r)); assert.match(r.res.msg, /closed; reopen it or start a new run/); assert.equal(creates(), 1, 'no second pull request');
  assert.ok(!existsSync(join(f.d, '.daylight/handoff.json'))); noMerge(f);
});
