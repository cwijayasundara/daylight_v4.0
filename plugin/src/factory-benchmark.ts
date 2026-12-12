// Reuses: git (clone, branch, push), yaml parser, loadConfig, the run CLI with --handoff pr and --summary-out, efficiency.costCells and the audit log.
// Custom: the commit-pinned case x variant x repetition matrix and its comparison report (spec 3); trials run through an injectable runner.
import { readFileSync, writeFileSync, mkdirSync, existsSync, readdirSync, rmSync, copyFileSync } from 'node:fs';
import { join, dirname, resolve, basename } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { arch, platform } from 'node:os';
import { parse } from 'yaml';
import { loadConfig } from './config.ts';
import { costCells } from './efficiency.ts';
import { readEvents, auditFile } from './lib/events.ts';

export interface Case { id: string; baseRef?: string; baseSha: string; inputFile: string; successDescription: { text: string; acceptanceChecks: string[]; requiredChecks: string[] } }
export interface Variant { name: string; configFile: string; configText: string; digest: string; models: any }
export interface Suite { name: string; repo: string; repetitions: number; cases: Case[]; variants: Variant[]; diff: { key: string; values: [unknown, unknown] } }
export const EVIDENCE_KEYS = ['tests', 'trace', 'judge', 'codeReview', 'securityReview', 'ci'] as const;
export interface Trial { suite: string; case: Case; variant: Variant; rep: number; branch: string; run: string }
export interface TrialResult { case: string; variant: string; rep: number; branch: string; run?: string; baseSha: string; configCommit?: string; status: 'measured' | 'launch_failure'; reason?: string; cleanupWarning?: string; reviewReady: boolean; seconds: number; costUsd: number; unpricedCalls: number; metered: boolean; touchpoints: number; stage?: string; headSha?: string; runner: string }
export type Runner = (t: Trial) => Promise<TrialResult>;

const sh = (cwd: string, args: string[]) => spawnSync('git', ['-c', 'user.name=daylight-bench', '-c', 'user.email=bench@daylight.invalid', ...args], { cwd, encoding: 'utf8' });
const esc = (x: string) => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const hasId = (text: string, id: string) => new RegExp('(^|[^\\w-])' + esc(id) + '(?![\\w-])').test(text);
const strs = (x: unknown): x is string[] => Array.isArray(x) && x.every((y) => typeof y === 'string' && y !== '');
const SHA = /^[0-9a-f]{40}$/, slug = (s: string) => s.replace(/[^A-Za-z0-9._-]+/g, '-');
const flat = (o: any, p = ''): Record<string, string> => o && typeof o === 'object' && !Array.isArray(o) ? Object.assign({}, ...Object.keys(o).map((k) => flat(o[k], p ? p + '.' + k : k))) : { [p]: JSON.stringify(o ?? null) };

/** Validates the suite and resolves every referenced file relative to it. Throws one message listing every problem. */
export function loadSuite(file: string): Suite {
  const dir = dirname(resolve(file)), errs: string[] = [];
  let raw: any; try { raw = parse(readFileSync(file, 'utf8')); } catch (e) { throw new Error('suite: cannot read ' + file + ': ' + (e as Error).message); }
  raw = raw ?? {};
  const path = (rel: unknown, what: string) => { const p = typeof rel === 'string' && rel ? resolve(dir, rel) : ''; if (!p || !existsSync(p)) errs.push(what + ': file not found: ' + rel); return p; };
  const reps = raw.repetitions ?? 1; if (!Number.isInteger(reps) || reps < 1) errs.push('repetitions must be a positive integer');
  if (typeof raw.repo !== 'string' || !raw.repo) errs.push('repo is required');
  const variants: Variant[] = [], cfgs: any[] = [];
  if (!Array.isArray(raw.variants) || raw.variants.length !== 2) errs.push('exactly two variants are required');
  for (const v of Array.isArray(raw.variants) ? raw.variants : []) {
    const p = path(v?.configFile, 'variant ' + v?.name); if (!v?.name || !/^[A-Za-z0-9._-]+$/.test(v.name)) errs.push('variant name must match [A-Za-z0-9._-]+: ' + v?.name);
    if (!p || !existsSync(p)) continue;
    const l = loadConfig(p); if (l.errors.length) { errs.push(...l.errors.map((e) => 'variant ' + v.name + ': ' + e)); continue; }
    if (l.config.scoring?.handoff_enabled === true) errs.push('variant ' + v.name + ': scoring.handoff_enabled must be false so scorer spend stays out of the comparison');
    cfgs.push(l.config); variants.push({ name: v.name, configFile: p, configText: readFileSync(p, 'utf8'), digest: createHash('sha256').update(JSON.stringify(l.config)).digest('hex'), models: l.config.models });
  }
  if (new Set(variants.map((v) => v.name)).size !== variants.length) errs.push('variant names must be unique');
  let diff: Suite['diff'] = { key: '', values: [null, null] };
  if (cfgs.length === 2) {
    const a = flat(cfgs[0]), b = flat(cfgs[1]), keys = [...new Set([...Object.keys(a), ...Object.keys(b)])].filter((k) => a[k] !== b[k]);
    if (keys.length !== 1) errs.push('variants must differ in exactly one resolved configuration key, found ' + (keys.join(', ') || 'none'));
    else diff = { key: keys[0], values: [JSON.parse(a[keys[0]] ?? 'null'), JSON.parse(b[keys[0]] ?? 'null')] };
  }
  const cases: Case[] = [];
  if (!Array.isArray(raw.cases) || !raw.cases.length) errs.push('at least one case is required');
  for (const c of Array.isArray(raw.cases) ? raw.cases : []) {
    const cid = typeof c?.id === 'string' ? c.id : '';
    if (!cid) errs.push('case id must be a non-empty string: ' + JSON.stringify(c?.id));
    if (!SHA.test(String(c?.baseSha))) errs.push('case ' + cid + ': baseSha must be a 40-character commit SHA');
    const p = path(c?.inputFile, 'case ' + cid), sd = c?.successDescription ?? {};
    if (sd.acceptanceChecks !== undefined && !strs(sd.acceptanceChecks)) errs.push('case ' + cid + ': successDescription.acceptanceChecks must be an array of strings');
    if (sd.requiredChecks !== undefined && !strs(sd.requiredChecks)) errs.push('case ' + cid + ': successDescription.requiredChecks must be an array of strings');
    const ac: string[] = strs(sd.acceptanceChecks) ? sd.acceptanceChecks : [], rc: string[] = strs(sd.requiredChecks) ? sd.requiredChecks : [];
    if (typeof sd.text !== 'string' || !sd.text || !(ac.length + rc.length)) errs.push('case ' + cid + ': successDescription needs text and acceptanceChecks or requiredChecks');
    const input = p && existsSync(p) ? readFileSync(p, 'utf8') : '';
    for (const id of ac) if (!hasId(input, id)) errs.push('case ' + cid + ': acceptance check ' + id + ' is not in ' + c?.inputFile);
    for (const id of rc) cfgs.forEach((g, i) => { if (!(g.ci?.required_checks ?? []).includes(id)) errs.push('case ' + cid + ': required check ' + id + ' is not in ci.required_checks of variant ' + variants[i]?.name); });
    cases.push({ id: cid, baseRef: c?.baseRef, baseSha: String(c?.baseSha), inputFile: p, successDescription: { text: sd.text, acceptanceChecks: ac, requiredChecks: rc } });
  }
  if (!cases.length || new Set(cases.map((c) => c.id)).size !== cases.length || cases.some((c) => !/^[A-Za-z0-9._-]+$/.test(c.id))) errs.push('case ids must be unique and match [A-Za-z0-9._-]+');
  const sname = slug(raw.name ?? basename(file).replace(/\.[^.]+$/, ''));
  if (!errs.length) for (const c of cases) for (const v of variants) if (sh(dir, ['check-ref-format', 'refs/heads/bench/' + [sname, c.id, v.name, 1].join('/')]).status !== 0) errs.push('case ' + c.id + ' variant ' + v.name + ': not a valid git branch name: bench/' + [sname, c.id, v.name, 'N'].join('/'));
  if (errs.length) throw new Error('suite invalid:\n' + errs.join('\n'));
  const repo = /^[a-z+]+:\/\/|^git@/.test(raw.repo) ? raw.repo : resolve(dir, raw.repo);
  return { name: sname, repo, repetitions: reps, cases, variants, diff };
}

/** One directory per trial; every part is escaped so no two trials can share one (the delimiter cannot appear in an escaped part). */
export const trialDir = (out: string, t: Trial) => join(out, 'trials', [t.suite, t.case.id, t.variant.name, t.rep].map((x) => String(x).replace(/[^A-Za-z0-9._-]/g, (ch) => '%' + ch.charCodeAt(0).toString(16))).join('~'));
/** The child's environment: the run id is ours, and an inherited audit root would send its log away from the trial checkout. */
export const childEnv = (base: Record<string, string | undefined>, run: string) => { const e: Record<string, string | undefined> = { ...base, DAYLIGHT_RUN: run }; delete e.DAYLIGHT_AUDIT_ROOT; return e; };

/** cases x repetitions x variants, interleaved so both arms of a pair run back to back. */
export function schedule(s: Suite): Trial[] {
  const out: Trial[] = [], stamp = Date.now().toString(36);
  for (const c of s.cases) for (let n = 1; n <= s.repetitions; n++) for (const v of s.variants) out.push({ suite: s.name, case: c, variant: v, rep: n, branch: 'bench/' + [s.name, c.id, v.name, n].join('/'), run: slug(['bench', s.name, c.id, v.name, n, stamp, Math.random().toString(36).slice(2, 6)].join('-')) });
  return out;
}

export const runnerIdentity = () => [platform(), arch(), 'node ' + process.version, (spawnSync('git', ['--version'], { encoding: 'utf8' }).stdout || 'git ?').trim(), process.env.DAYLIGHT_RUNNER_ID ?? ''].join(' | ');

/** Workflows that define a job for a required check must run for pull requests into bench/** (no branch filter, or a filter that lists it); if none define one, every workflow must. Returns an error naming the offenders. */
export function workflowsTrigger(dir: string, required: string[] = []): string | null {
  const wd = join(dir, '.github/workflows'), files = existsSync(wd) ? readdirSync(wd).filter((f) => /\.ya?ml$/.test(f)).sort() : [];
  if (!files.length) return 'no workflow files: required checks could not run on the bench branch';
  const docs = files.map((f) => { let y: any; try { y = parse(readFileSync(join(wd, f), 'utf8')); } catch { /* unreadable: treated as not triggering */ } return { f, y }; });
  const defines = (y: any) => Object.entries(y?.jobs ?? {}).some(([k, j]: [string, any]) => required.includes(k) || required.includes(j?.name));
  const rel = docs.filter((d) => defines(d.y)), chosen = rel.length ? rel : docs;
  const bad = chosen.filter(({ y }) => {
    const on = y?.on ?? y?.[true as any], pr = Array.isArray(on) ? (on.includes('pull_request') ? {} : undefined) : typeof on === 'string' ? (on === 'pull_request' ? {} : undefined) : on?.pull_request === undefined ? undefined : on.pull_request ?? {};
    if (!pr) return true;
    const br: string[] | undefined = pr.branches, ign: string[] = pr['branches-ignore'] ?? [];
    return !((!br || br.some((x) => x === 'bench/**' || x === '**')) && !ign.some((x) => 'bench/x'.startsWith(x.replace(/\*+$/, ''))));
  }).map((d) => d.f);
  return bad.length ? 'workflow' + (bad.length > 1 ? 's ' : ' ') + bad.join(', ') + (bad.length > 1 ? ' do' : ' does') + ' not trigger on pull requests to bench/** (add that branch pattern or drop the branch filter)' : null;
}

export interface Invocation { cwd: string; run: string; input: string; branch: string; summaryFile: string }
export type Invoke = (i: Invocation) => { status: number | null; stderr?: string };
/** Runs the current Daylight revision's CLI in the trial checkout. */
export const spawnInvoke = (timeoutS = 7200): Invoke => (i) => {
  const cli = join(dirname(fileURLToPath(import.meta.url)), 'cli.ts');
  const r = spawnSync('node', [cli, 'run', i.input, '--base', i.branch, '--handoff', 'pr', '--summary-out', i.summaryFile], { cwd: i.cwd, env: childEnv(process.env, i.run) as NodeJS.ProcessEnv, encoding: 'utf8', timeout: timeoutS * 1000 });
  return { status: r.status, stderr: r.stderr };
};

/** One trial against real git: fresh clone, base branch at baseSha plus a config commit, pushed before the run and deleted after. */
export function gitRunner(o: { repo: string; out: string; invoke: Invoke }): Runner {
  const runner = runnerIdentity();
  return async (t) => {
    const tdir = trialDir(o.out, t), dir = join(tdir, 'checkout'), res: TrialResult = { case: t.case.id, variant: t.variant.name, rep: t.rep, branch: t.branch, run: t.run, baseSha: t.case.baseSha, status: 'launch_failure', reviewReady: false, seconds: 0, costUsd: 0, unpricedCalls: 0, metered: true, touchpoints: 0, runner };
    const fail = (reason: string) => ({ ...res, reason }), audit = join(dir, '.daylight', 'audit', t.run + '.jsonl');
    let pushed = false, warning: string | undefined;
    const body = async (): Promise<TrialResult> => {
      rmSync(dir, { recursive: true, force: true }); mkdirSync(tdir, { recursive: true });
      const c = spawnSync('git', ['clone', '-q', o.repo, dir], { encoding: 'utf8' }); if (c.status !== 0) return fail('clone failed: ' + c.stderr.trim());
      if (sh(dir, ['cat-file', '-e', t.case.baseSha + '^{commit}']).status !== 0 && (sh(dir, ['fetch', '-q', 'origin', t.case.baseSha]).status !== 0 || sh(dir, ['cat-file', '-e', t.case.baseSha + '^{commit}']).status !== 0)) return fail('baseSha ' + t.case.baseSha + ' is not fetchable from origin');
      if (sh(dir, ['checkout', '-q', '-B', t.branch, t.case.baseSha]).status !== 0) return fail('cannot create ' + t.branch);
      writeFileSync(join(dir, 'daylight.yaml'), t.variant.configText);
      sh(dir, ['add', 'daylight.yaml']); const cm = sh(dir, ['commit', '-q', '--allow-empty', '-m', 'bench: ' + t.variant.name + ' configuration']); if (cm.status !== 0) return fail('config commit failed: ' + cm.stderr.trim());
      res.configCommit = sh(dir, ['rev-parse', 'HEAD']).stdout.trim();
      const wf = workflowsTrigger(dir, t.case.successDescription.requiredChecks); if (wf) return fail(wf);
      const p = sh(dir, ['push', '-q', '--force', 'origin', t.branch]); if (p.status !== 0) return fail('push failed: ' + p.stderr.trim());
      pushed = true;
      const summaryFile = join(tdir, 'summary.json'), t0 = Date.now();
      const inv = o.invoke({ cwd: dir, run: t.run, input: t.case.inputFile, branch: t.branch, summaryFile });
      const elapsed = (Date.now() - t0) / 1000;
      let sum: any, ho: any; try { sum = JSON.parse(readFileSync(summaryFile, 'utf8')); } catch { /* no summary: measured as a failure below */ }
      try { ho = JSON.parse(readFileSync(join(dir, '.daylight/handoff.json'), 'utf8')); } catch { /* no handoff */ }
      const { total, unpriced } = costCells(readEvents(audit));
      const ready = sum?.result?.ok === true && sum.result.stage === 'review-ready' && ho?.run === t.run && !!ho.headSha && !!ho.prUrl && EVIDENCE_KEYS.every((k) => Array.isArray(ho.evidence?.[k]) && ho.evidence[k].length > 0);
      if (existsSync(summaryFile)) copyFileSync(summaryFile, join(tdir, 'evidence-summary.json'));
      return { ...res, status: 'measured', reason: ready ? undefined : sum ? 'stopped at ' + (sum.result?.stage ?? '?') + ': ' + String(sum.result?.msg ?? '').slice(0, 200) : 'no summary written (exit ' + inv.status + '): ' + (inv.stderr ?? '').slice(-200), reviewReady: ready, seconds: sum?.totals?.seconds ?? elapsed, costUsd: total, unpricedCalls: unpriced, metered: !!sum && unpriced === 0 && !(sum.totals?.unmetered_calls > 0), touchpoints: sum?.touchpoints ?? 0, stage: sum?.result?.stage, headSha: ho?.headSha };
    };
    let out: TrialResult;
    try { out = await body(); }
    finally {
      // keep what the checkout holds as evidence before it goes
      for (const [from, to] of [[join(dir, '.daylight/handoff.json'), 'handoff.json'], [audit, 'audit.jsonl']]) try { if (existsSync(from)) copyFileSync(from, join(tdir, to)); } catch { /* best effort */ }
      if (pushed) { const d = sh(dir, ['push', '-q', 'origin', '--delete', t.branch]); if (d.status !== 0) warning = 'could not delete remote branch ' + t.branch + ': ' + d.stderr.trim(); }
      rmSync(dir, { recursive: true, force: true });
    }
    return warning ? { ...out, cleanupWarning: warning } : out;
  };
}

const sum = (a: number[]) => a.reduce((x, y) => x + y, 0);
export function arm(name: string, v: Variant, rs: TrialResult[]) {
  const ok = rs.filter((r) => r.reviewReady), bad = rs.filter((r) => !r.reviewReady), metered = rs.every((r) => r.metered && !r.unpricedCalls), cost = sum(rs.map((r) => r.costUsd));
  return { name, configDigest: v.digest, models: v.models, scheduled: rs.length, reviewReady: ok.length, launchFailures: rs.filter((r) => r.status === 'launch_failure').length, failures: bad.length,
    handoffSecondsMean: ok.length ? sum(ok.map((r) => r.seconds)) / ok.length : null, failedElapsedSeconds: sum(bad.map((r) => r.seconds)), totalKnownCostUsd: cost, unpricedCalls: sum(rs.map((r) => r.unpricedCalls)), metered,
    costPerSuccess: ok.length && metered ? cost / ok.length : null, humanTouchpoints: sum(rs.map((r) => r.touchpoints)) };
}

/** Runs every scheduled trial (a throw is a launch failure) and builds the versioned comparison. */
export async function runMatrix(s: Suite, runner: Runner, o: { stubbed?: boolean; revision?: string } = {}) {
  const trials = schedule(s), results: TrialResult[] = [];
  for (const t of trials) {
    try { results.push(await runner(t)); }
    catch (e) { results.push({ case: t.case.id, variant: t.variant.name, rep: t.rep, branch: t.branch, run: t.run, baseSha: t.case.baseSha, status: 'launch_failure', reason: (e as Error).message, reviewReady: false, seconds: 0, costUsd: 0, unpricedCalls: 0, metered: false, touchpoints: 0, runner: runnerIdentity() }); }
  }
  return buildReport(s, results, trials.length, o);
}
export function buildReport(s: Suite, results: TrialResult[], scheduled: number, o: { stubbed?: boolean; revision?: string } = {}) {
  const arms = s.variants.map((v) => arm(v.name, v, results.filter((r) => r.variant === v.name)));
  const runners = [...new Set(results.map((r) => r.runner))], comparable = runners.length <= 1, need = Math.ceil((s.repetitions * s.cases.length) / 2), gap = Math.abs(arms[0].reviewReady - arms[1].reviewReady);
  const winner = !comparable ? { name: null, reason: 'non-comparable runner or toolchain identity' } : o.stubbed ? { name: null, reason: 'stubbed run: no performance claim' } : gap >= need ? { name: arms[0].reviewReady > arms[1].reviewReady ? arms[0].name : arms[1].name, reason: 'review-ready counts differ by ' + gap + ' (needs ' + need + ')' } : { name: null, reason: 'insufficient sample' };
  const belowLivePilotMinimum = !o.stubbed && s.repetitions < 3;
  return { version: 1, suite: s.name, generatedAt: new Date().toISOString(), daylightRevision: o.revision ?? 'unknown', mode: o.stubbed ? 'stubbed' : 'live', repetitions: s.repetitions, belowLivePilotMinimum, cases: s.cases.map((c) => ({ id: c.id, baseSha: c.baseSha })), scheduled, difference: { key: s.diff.key, baseline: s.diff.values[0], candidate: s.diff.values[1] }, comparable, runners, arms, winner, trials: results };
}

/** Errors that make a report unfit to attach as evidence. */
export function validateReport(r: any): string[] {
  const e: string[] = [], n = (x: unknown) => typeof x === 'number' && isFinite(x);
  if (r?.version !== 1) e.push('report version must be 1');
  if (!Array.isArray(r?.arms) || r.arms.length !== 2) return [...e, 'report needs two arms'];
  if (!Array.isArray(r.trials) || r.trials.length !== r.scheduled) e.push('report must hold a result or launch failure for every scheduled trial');
  const num = ['scheduled', 'reviewReady', 'launchFailures', 'failures', 'failedElapsedSeconds', 'totalKnownCostUsd', 'unpricedCalls', 'humanTouchpoints'], orNull = ['handoffSecondsMean', 'costPerSuccess'];
  for (const a of r.arms) {
    if (!a || typeof a.name !== 'string' || !n(a.scheduled) || !n(a.reviewReady) || a.reviewReady > a.scheduled) e.push('arm ' + a?.name + ' has invalid counts');
    for (const k of num) if (!n(a?.[k])) e.push('arm ' + a?.name + ' has invalid ' + k);
    for (const k of orNull) if (a?.[k] !== null && !n(a?.[k])) e.push('arm ' + a?.name + ' has invalid ' + k);
  }
  if (r.arms[0]?.scheduled + r.arms[1]?.scheduled !== r.scheduled) e.push('arm sample sizes do not add up to the scheduled trials');
  if (typeof r.difference?.key !== 'string' || typeof r.comparable !== 'boolean' || !r.winner || typeof r.winner.reason !== 'string' || !['live', 'stubbed'].includes(r.mode)) e.push('report is missing difference, comparable, winner or mode');
  else if (r.winner.name !== null) {
    const need = Math.ceil((r.repetitions * (Array.isArray(r.cases) ? r.cases.length : 0)) / 2), gap = Math.abs(r.arms[0].reviewReady - r.arms[1].reviewReady);
    if (r.mode !== 'live' || !r.comparable || !(gap >= need) || !(r.winner.name === (r.arms[0].reviewReady > r.arms[1].reviewReady ? r.arms[0].name : r.arms[1].name))) e.push('winner is not supported: a winner needs a live, comparable run and a review-ready gap of ceil(repetitions * cases / 2)');
  }
  if (Array.isArray(r.trials) && r.trials.some((t: any) => !t || typeof t !== 'object')) e.push('report has an invalid trial entry');
  return e;
}

export function renderMarkdown(r: ReturnType<typeof buildReport>): string {
  const f = (x: number | null, d = 2) => (x === null ? 'n/a' : x.toFixed(d)), a = r.arms;
  return ['# Benchmark ' + r.suite + ' (' + r.mode + ')', '', 'Daylight revision ' + r.daylightRevision + '. Differing key `' + r.difference.key + '`: baseline ' + JSON.stringify(r.difference.baseline) + ', candidate ' + JSON.stringify(r.difference.candidate) + '.',
    (r.belowLivePilotMinimum ? 'Below the live pilot minimum of 3 repetitions: treat as exploratory.' : ''), 'Comparable: ' + r.comparable + '. Winner: ' + (r.winner.name ?? 'none') + ' (' + r.winner.reason + ').', '', '| metric | ' + a.map((x) => x.name).join(' | ') + ' |', '|---|' + a.map(() => '---|').join(''),
    ...([['review-ready / scheduled', (x: any) => x.reviewReady + '/' + x.scheduled], ['launch failures', (x: any) => x.launchFailures], ['mean seconds to handoff', (x: any) => f(x.handoffSecondsMean, 1)], ['failed trials: elapsed seconds', (x: any) => x.failures + ': ' + f(x.failedElapsedSeconds, 1)],
      ['total known spend (USD)', (x: any) => f(x.totalKnownCostUsd, 4)], ['unpriced calls', (x: any) => x.unpricedCalls], ['cost per success (USD)', (x: any) => f(x.costPerSuccess, 4)], ['human touchpoints', (x: any) => x.humanTouchpoints]] as [string, (x: any) => unknown][]).map(([m, g]) => '| ' + m + ' | ' + a.map(g).join(' | ') + ' |'),
    '', '| case | variant | rep | outcome |', '|---|---|---|---|', ...r.trials.map((t) => '| ' + t.case + ' | ' + t.variant + ' | ' + t.rep + ' | ' + (t.reviewReady ? 'review-ready' : t.status === 'launch_failure' ? 'launch failure: ' + t.reason : 'not ready: ' + (t.reason ?? t.stage)) + ' |'), ''].join('\n');
}

export const daylightRevision = () => { const d = dirname(fileURLToPath(import.meta.url)), h = sh(d, ['rev-parse', 'HEAD']).stdout.trim(); return h ? h + (sh(dirname(d), ['status', '--porcelain', '--', '.']).stdout.trim() ? '+dirty' : '') : 'unknown'; };
export async function benchmarkRun(suiteFile: string, out: string, invoke: Invoke = spawnInvoke()) {
  const s = loadSuite(suiteFile); mkdirSync(out, { recursive: true });
  const r = await runMatrix(s, gitRunner({ repo: s.repo, out, invoke }), { stubbed: !!(process.env.DAYLIGHT_CLAUDE || process.env.DAYLIGHT_GH), revision: daylightRevision() });
  writeFileSync(join(out, 'comparison.json'), JSON.stringify(r, null, 2)); writeFileSync(join(out, 'comparison.md'), renderMarkdown(r));
  return r;
}
