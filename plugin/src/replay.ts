// Reuses: loadPlan (the planned task ids), daylight's own inner-loop and sensors commands (run as child processes), claude -p cost JSON. Glue: side-by-side cost vs quality table.
import { cpSync, mkdtempSync, readdirSync, existsSync, readFileSync, rmSync } from 'node:fs';
import { join, basename, dirname, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { load } from './metrics.ts';
import type { DEvent } from './lib/events.ts';
import { loadPlan } from './plan.ts';

const CLI = join(dirname(fileURLToPath(import.meta.url)), 'cli.ts');

export interface ReplayRow { case: string; config: string; cost: number; sensors: boolean; verdict: string; passed: boolean }
export interface ParetoPoint { config: string; cases: number; passed: number; passRate: number; totalCost: number; costPerPass: number | null; pareto: boolean }

/** Aggregate replay rows by config and mark the Pareto frontier (higher pass rate, lower cost). */
export function pareto(rows: ReplayRow[]): ParetoPoint[] {
  const by = new Map<string, ReplayRow[]>();
  for (const r of rows) { const a = by.get(r.config) ?? []; a.push(r); by.set(r.config, a); }
  const pts: ParetoPoint[] = [...by.entries()].map(([config, rs]) => {
    const cases = rs.length, passed = rs.filter((r) => r.passed).length, totalCost = rs.reduce((s, r) => s + r.cost, 0);
    return { config, cases, passed, passRate: cases ? passed / cases : 0, totalCost, costPerPass: passed ? totalCost / passed : null, pareto: true };
  });
  for (const p of pts) p.pareto = !pts.some((o) => o !== p && o.totalCost <= p.totalCost && o.passRate >= p.passRate && (o.totalCost < p.totalCost || o.passRate > p.passRate));
  return pts.sort((a, b) => b.passRate - a.passRate || a.totalCost - b.totalCost);
}

export function formatPareto(pts: ParetoPoint[]): string {
  const fmt = (p: ParetoPoint) => '| ' + p.config + ' | ' + p.passed + '/' + p.cases + ' (' + Math.round(p.passRate * 100) + '%) | $' + p.totalCost.toFixed(4) + ' | ' + (p.costPerPass === null ? '—' : '$' + p.costPerPass.toFixed(4)) + ' | ' + (p.pareto ? 'yes' : 'no') + ' |';
  return '| config | pass rate | total cost | cost/pass | pareto |\n|---|---|---|---|---|\n' + pts.map(fmt).join('\n') + '\n';
}

/** Why a case did or did not pass, from the planned ids, the inner command's result and the final verdict per task id. 'pass' only when every planned task did. */
function judge(expectedIds: string[], innerStatus: number | null, innerOutput: string, events: DEvent[]): string {
  if (!expectedIds.length) return 'invalid plan';
  if (innerStatus !== 0) return 'error';
  let map: unknown;
  try { map = JSON.parse(innerOutput); } catch { return 'invalid result'; }
  if (!map || typeof map !== 'object' || Array.isArray(map)) return 'invalid result';
  const status = map as Record<string, unknown>, last = new Map<string, unknown>();
  for (const e of events) if (e.kind === 'verdict' && typeof e.task === 'string') last.set(e.task, e.verdict); // the final verdict per task id
  const bad = expectedIds.find((id) => status[id] !== 'passed');
  if (bad) return (status[bad] === undefined ? 'missing' : String(status[bad])) + ' ' + bad;
  const unproven = expectedIds.find((id) => last.get(id) !== 'pass');
  return unproven ? 'no pass verdict ' + unproven : 'pass';
}

/** The per-case decision: every planned task passed with a final passing verdict, the inner command succeeded, and the sensors passed. */
export function replayPassed(expectedIds: string[], innerStatus: number | null, innerOutput: string, events: DEvent[], sensorsOk: boolean): boolean {
  return sensorsOk && judge(expectedIds, innerStatus, innerOutput, events) === 'pass';
}

/** Display names: the basename, widened with its parent directory (then a counter) only where two configs would collide. */
function displayNames(cfgs: string[]): string[] {
  const base = cfgs.map((c) => basename(c)), count = (xs: string[], x: string) => xs.filter((y) => y === x).length;
  const wide = cfgs.map((c, i) => (count(base, base[i]) > 1 ? basename(dirname(c)) + '/' + base[i] : base[i]));
  return wide.map((w, i) => (count(wide, w) > 1 ? w + '#' + (wide.slice(0, i + 1).filter((y) => y === w).length) : w));
}

function git(cwd: string, args: string[]) { return spawnSync('git', ['-c', 'user.name=daylight', '-c', 'user.email=daylight@localhost', ...args], { cwd, encoding: 'utf8' }); }

/** The rendered tables plus whether every case passed (the CLI exits nonzero when not). */
export function replayDetailed(casesDir: string, n: number, configs: string[]): { table: string; ok: boolean; rows: ReplayRow[] } {
  const rows: ReplayRow[] = [], cfgPaths = configs.map((c) => resolve(c)), names = displayNames(cfgPaths);
  for (const c of readdirSync(casesDir).sort().slice(0, n)) cfgPaths.forEach((cfg, ci) => {
    const copy = mkdtempSync(join(tmpdir(), 'replay-')); cpSync(join(casesDir, c), copy, { recursive: true });
    let gitError = '';
    if (!existsSync(join(copy, '.git'))) for (const a of [['init', '-q', '-b', 'main'], ['add', '-A'], ['commit', '-q', '-m', 'init']]) { const r = git(copy, a); if (r.status !== 0) { gitError = 'git ' + a[0] + ' failed: ' + (r.stderr || r.error?.message || 'exit ' + r.status).trim().split('\n')[0]; break; } }
    const auditRoot = mkdtempSync(join(tmpdir(), 'replay-audit-')), run = 'replay-' + c; // fresh per trial, outside the copied fixture
    const env = { ...process.env, DAYLIGHT_RUN: run, DAYLIGHT_AUDIT_ROOT: auditRoot };
    let ids: string[] = [];
    try { ids = loadPlan(join(copy, 'plan.json')).map((t) => t.id); } catch { /* an unreadable plan is a failed case, not a crash */ }
    const args = [CLI, 'inner', 'run', '--plan', join(copy, 'plan.json'), '--config', cfg];
    if (existsSync(join(copy, 'spec.md'))) args.push('--spec', join(copy, 'spec.md'));
    const inner = ids.length && !gitError ? spawnSync('node', args, { cwd: copy, env, encoding: 'utf8' }) : { status: null, stdout: '' };
    const sensors = gitError ? { status: null } : spawnSync('node', [CLI, 'sensors', 'run', '--config', cfg], { cwd: copy, env, encoding: 'utf8' });
    const f = join(auditRoot, '.daylight', 'audit', run + '.jsonl'), evs = existsSync(f) ? load(f) : [];
    rmSync(auditRoot, { recursive: true, force: true });
    const cost = evs.filter((e) => e.kind === 'x_usage').reduce((s, e) => s + (e.cost_usd ?? 0), 0);
    const sensOk = sensors.status === 0;
    rows.push({ case: c, config: names[ci], cost, sensors: sensOk, verdict: gitError || judge(ids, inner.status, inner.stdout ?? '', evs), passed: !gitError && replayPassed(ids, inner.status, inner.stdout ?? '', evs, sensOk) });
  });
  const perCase = '| case | config | cost | sensors | verdict |\n|---|---|---|---|---|\n' +
    rows.map((r) => '| ' + r.case + ' | ' + r.config + ' | $' + r.cost.toFixed(4) + ' | ' + (r.sensors ? 'pass' : 'FAIL') + ' | ' + r.verdict + ' |').join('\n') + '\n';
  return { table: rows.length ? perCase + '\n' + formatPareto(pareto(rows)) : perCase, ok: rows.length > 0 && rows.every((r) => r.passed), rows };
}

export function replay(casesDir: string, n: number, configs: string[]): string { return replayDetailed(casesDir, n, configs).table; }
