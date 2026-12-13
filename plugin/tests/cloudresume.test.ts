// Cloud runs push their state and run branch at every checkpoint, and a fresh machine resumes from them (Task 5).
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync, chmodSync } from 'node:fs';
import { join } from 'node:path';
import { tmp, PLUGIN, events } from './helpers.ts';
import { fixture, sh } from './pipelinelib.ts';

const cloudFixture = (runtime: 'cloud' | 'local') => {
  const state = tmp(), origin = tmp();
  sh(state, 'git init -q --bare'); sh(origin, 'git init -q --bare -b main');
  const f = fixture(false, (y) => y.replace('target: local', runtime === 'cloud' ? 'target: remote\n  mode: service' : 'target: local') + 'runtime: ' + runtime + '\nstate:\n  remote: ' + state + '\n');
  sh(f.d, 'git remote add origin ' + origin + ' && git push -q origin main');
  return { ...f, state, origin };
};
/** The pipeline in any checkout (a fresh clone too), with the fixture's stubs. */
const runIn = (f: ReturnType<typeof cloudFixture>, cwd: string, args: string[], extra: Record<string, string> = {}) => {
  const env: Record<string, string> = { ...process.env, ...extra, DAYLIGHT_RUN: 'e1', DAYLIGHT_CLAUDE: join(f.aux, 'claude-stub.cjs'), DAYLIGHT_DOCKER: join(f.aux, 'docker-stub'), STUB_LOG: join(f.aux, 'calls.log'), STUB_CLI: join(PLUGIN, 'src/cli.ts') } as any;
  delete env.NODE_TEST_CONTEXT; delete env.DAYLIGHT_AUDIT_ROOT;
  const r = spawnSync('node', [join(PLUGIN, 'src/cli.ts'), 'run', 'prd.md', '--agents', ...args], { cwd, env, encoding: 'utf8', timeout: 240000 });
  let res: any = {}; try { res = JSON.parse(r.stdout.trim().split('\n').pop()!); } catch { /* keep empty */ }
  return { res, err: r.stderr };
};
const show = (r: any) => JSON.stringify(r.res) + '\n' + r.err.slice(-2000);
const savedState = (state: string) => JSON.parse(sh(state, 'git show run/e1:run-state.json').stdout || '{}');

test('cloud: a run stopped after plan has its state and run branch pushed', () => {
  const f = cloudFixture('cloud'); const r = runIn(f, f.d, ['--stop-after', 'plan']);
  assert.equal(r.res.stage, 'plan', show(r));
  assert.equal(savedState(f.state).phases?.plan, true);
  assert.equal(sh(f.origin, 'git rev-parse daylight/run-e1').stdout.trim(), sh(f.d, 'git rev-parse daylight/run-e1').stdout.trim());
  assert.ok(events(f.d, 'e1').some((e) => e.kind === 'x_branch_push' && e.ok === true));
});

/** A git on PATH that logs GIT_TERMINAL_PROMPT with its arguments, then runs the real git. */
const promptLoggingGit = () => {
  const bin = tmp(), log = join(bin, 'git.log'), real = sh(bin, 'command -v git').stdout.trim();
  writeFileSync(join(bin, 'git'), '#!/bin/bash\necho "${GIT_TERMINAL_PROMPT:-unset} $*" >> ' + log + '\nexec ' + real + ' "$@"\n'); chmodSync(join(bin, 'git'), 0o755);
  return { env: { PATH: bin + ':' + process.env.PATH }, lines: (re: RegExp) => (existsSync(log) ? readFileSync(log, 'utf8').split('\n').filter((l) => re.test(l)) : []) };
};

test('cloud: a fresh clone with no .daylight resumes the run from the state repo and origin', () => {
  const f = cloudFixture('cloud'), g = promptLoggingGit();
  assert.equal(runIn(f, f.d, ['--stop-after', 'plan'], g.env).res.stage, 'plan');
  const c = tmp(); sh(c, 'git clone -q ' + f.origin + ' .');
  assert.equal(existsSync(join(c, '.daylight')), false);
  assert.notEqual(sh(c, 'git show-ref --verify --quiet refs/heads/daylight/run-e1').status, 0);
  const r = runIn(f, c, ['--resume', '--stop-after', 'inner'], g.env);
  const net = [...g.lines(/ push -q origin daylight\/run-e1$/), ...g.lines(/ fetch -q origin daylight\/run-e1:daylight\/run-e1$/)];
  assert.ok(g.lines(/ push -q origin daylight\/run-e1$/).length && g.lines(/ fetch -q origin daylight\/run-e1:/).length, 'run-branch push and fetch were made');
  assert.deepEqual(net.filter((l) => !l.startsWith('0 ')), [], 'run-branch push/fetch run with GIT_TERMINAL_PROMPT=0');
  assert.doesNotMatch(r.res.msg ?? '', /no run "e1" to resume|run branch is missing/, show(r));
  assert.equal(r.res.stage, 'inner', show(r));
  assert.equal(f.count('design'), 1, 'design is not redone'); assert.equal(f.count('plan'), 1, 'plan is not redone');
  assert.equal(savedState(f.state).phases?.inner, true);
  assert.ok(savedState(f.state).tasks?.t1 === 'passed');
});

test('local: no run branch push and no state repo writes', () => {
  const f = cloudFixture('local'); const r = runIn(f, f.d, ['--stop-after', 'plan']);
  assert.equal(r.res.stage, 'plan', show(r));
  assert.equal(sh(f.origin, "git for-each-ref --format='%(refname:short)' refs/heads").stdout.trim(), 'main');
  assert.equal(sh(f.state, 'git branch --list').stdout.trim(), '');
  assert.ok(!events(f.d, 'e1').some((e) => e.kind === 'x_branch_push' || e.kind === 'x_state_push'));
});
