import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, chmodSync } from 'node:fs';
import { join } from 'node:path';
import { tmp, put, events } from './helpers.ts';
import { STATE_PATHS, stateRemote, saveState, restoreState } from '../src/statestore.ts';

const sh = (cwd: string, ...a: string[]) => spawnSync('git', a, { cwd, encoding: 'utf8' });
const repo = () => { const d = tmp(); sh(d, 'init', '-q'); sh(d, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'init'); return d; };
const bare = () => { const d = tmp(); sh(d, 'init', '-q', '--bare'); return d; };
const cloud = (remote: string) => ({ runtime: 'cloud', state: { remote } });
const FILES = ['run-state.json', 'state.json', 'plan.json', 'inputs/a.md', 'escalations/e.json', 'stop', 'gate-request.md', 'audit/old.txt', 'trace.json', 'reviews/r.md', 'pr-body.md', 'handoff.json', 'reports/x.md', 'state/degraded', 'lessons/r1.json'];
const fill = (d: string) => { for (const f of FILES) put(d, '.daylight/' + f, 'content of ' + f); put(d, '.daylight/run.lock', 'lock'); put(d, '.daylight/sensors/x', 'cache'); };
process.env.DAYLIGHT_RUN = 'r1';

test('local runtime saves nothing and is ok', () => {
  const d = repo(), b = bare(); fill(d);
  assert.equal(saveState(d, { runtime: 'local', state: { remote: b } }, 'r1').ok, true);
  assert.equal(sh(b, 'branch', '--list').stdout.trim(), '');
});
test('cloud save pushes only state paths, leaves HEAD and tree alone, chains commits', () => {
  const d = repo(), b = bare(); fill(d);
  const head = sh(d, 'rev-parse', 'HEAD').stdout, status = sh(d, 'status', '--porcelain').stdout;
  const r = saveState(d, cloud(b), 'r1');
  assert.equal(r.ok, true, r.detail);
  const tree = sh(b, 'ls-tree', '-r', '--name-only', 'run/r1').stdout.split('\n').filter(Boolean);
  assert.deepEqual(tree.sort(), [...FILES].sort());
  assert.ok(!tree.some((f) => /run\.lock|sensors/.test(f)));
  assert.equal(sh(d, 'rev-parse', 'HEAD').stdout, head);
  assert.equal(sh(d, 'status', '--porcelain').stdout, status);
  assert.ok(STATE_PATHS.includes('inputs'));
  const first = sh(b, 'rev-parse', 'run/r1').stdout.trim();
  put(d, '.daylight/state.json', 'changed');
  assert.equal(saveState(d, cloud(b), 'r1').ok, true);
  assert.equal(sh(b, 'rev-parse', 'run/r1~1').stdout.trim(), first);
  assert.ok(events(d).some((e) => e.kind === 'x_state_push' && e.ok === true));
});
test('a fresh clone that never restored still extends the remote branch', () => {
  const a = repo(), b = bare(), c = repo(); fill(a); fill(c);
  assert.equal(saveState(a, cloud(b), 'r1').ok, true);
  put(c, '.daylight/state.json', 'from c');
  const r = saveState(c, cloud(b), 'r1');
  assert.equal(r.ok, true, r.detail);
  assert.equal(sh(b, 'rev-list', '--count', 'run/r1').stdout.trim(), '2');
  assert.equal(sh(b, 'show', 'run/r1:state.json').stdout, 'from c');
});
test('secret-like content blocks the push', () => {
  const d = repo(), b = bare(); fill(d); put(d, '.daylight/reports/leak.md', 'key AKIA' + 'ABCDEFGHIJKLMNOP');
  const r = saveState(d, cloud(b), 'r1');
  assert.equal(r.ok, false); assert.match(r.detail, /secret-like content in .*leak\.md; state not pushed/);
  assert.equal(r.secret, 'reports/leak.md', 'the hit names the file so the run can stop for a human');
  assert.equal(sh(b, 'branch', '--list').stdout.trim(), '');
});
test('unreachable remote returns ok:false, audits, does not throw', () => {
  const d = repo(); fill(d);
  const r = saveState(d, cloud(join(tmp(), 'nope.git')), 'r1');
  assert.equal(r.ok, false);
  assert.ok(events(d).some((e) => e.kind === 'x_state_push' && e.ok === false));
});
test('restore into a fresh clone; unknown run is not restored', () => {
  const d = repo(), b = bare(); fill(d); assert.equal(saveState(d, cloud(b), 'r1').ok, true);
  const c = repo();
  assert.equal(existsSync(join(c, '.daylight')), false);
  const r = restoreState(c, cloud(b), 'r1');
  assert.deepEqual([r.ok, r.restored], [true, true], r.detail);
  for (const f of FILES) assert.equal(readFileSync(join(c, '.daylight', f), 'utf8'), 'content of ' + f);
  assert.equal(existsSync(join(c, '.daylight/run.lock')), false);
  const u = restoreState(repo(), cloud(b), 'zzz');
  assert.deepEqual([u.ok, u.restored], [true, false]);
});
test('every state git call runs with GIT_TERMINAL_PROMPT=0 (a missing credential fails fast)', () => {
  const d = repo(), b = bare(), c = repo(), bin = tmp(), log = join(bin, 'git.log'); fill(d);
  const real = spawnSync('bash', ['-c', 'command -v git'], { encoding: 'utf8' }).stdout.trim();
  put(bin, 'git', '#!/bin/bash\necho "$GIT_TERMINAL_PROMPT $*" >> ' + log + '\nexec ' + real + ' "$@"\n'); chmodSync(join(bin, 'git'), 0o755);
  const old = process.env.PATH; process.env.PATH = bin + ':' + old;
  try {
    assert.equal(saveState(d, cloud(b), 'r1').ok, true);
    assert.equal(restoreState(c, cloud(b), 'r1').restored, true);
  } finally { process.env.PATH = old; }
  const calls = readFileSync(log, 'utf8').trim().split('\n');
  for (const k of ['ls-remote', 'fetch', 'push']) assert.ok(calls.some((l) => l.includes(' ' + k + ' ')), 'a ' + k + ' call was made');
  assert.deepEqual(calls.filter((l) => !l.startsWith('0 ')), [], 'every call had GIT_TERMINAL_PROMPT=0');
});
test('stateRemote prefers config, else derives from the repo slug', () => {
  assert.equal(stateRemote(repo(), { state: { remote: 'X' } }), 'X');
  assert.equal(stateRemote(repo(), { github: { repo: 'o/r' } }), 'https://github.com/o/r-daylight-state.git');
});
