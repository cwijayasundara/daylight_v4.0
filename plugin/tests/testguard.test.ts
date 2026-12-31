import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, unlinkSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { cli, tmp, put, events, MIN_YAML } from './helpers.ts';
import { testsWeakened } from '../src/testguard.ts';

const sh = (d: string, c: string) => spawnSync('bash', ['-c', c], { cwd: d, encoding: 'utf8' });
const commit = (d: string, m: string) => sh(d, 'git add -A && git -c user.name=t -c user.email=t@t commit -qm ' + m);
const JS = "test('AC-1 adds', () => {});\nit(\"AC-2 subtracts\", () => {});\n";
const PY = 'def test_ac3_divides():\n    pass\n';
const RS = '#[test]\nfn ac4_multiplies() {}\n';
function repo() {
  const d = tmp();
  put(d, 'tests/a.test.ts', JS); put(d, 'tests/test_b.py', PY); put(d, 'tests/c.rs', RS); put(d, 'README.md', 'x');
  sh(d, 'git init -q -b main'); commit(d, 'init'); sh(d, 'git checkout -qb f');
  return d;
}
const after = (change: (d: string) => void) => { const d = repo(); change(d); commit(d, 'change'); return testsWeakened(d, 'main', 'f').join('\n'); };

test('adding tests, editing assertions and moving a test to another file are allowed', () => {
  assert.equal(after((d) => put(d, 'tests/a.test.ts', JS.replace('{}', '{ assert(1); }') + "test('AC-5 more', () => {});\n")), '');
  assert.equal(after((d) => renameSync(join(d, 'tests/a.test.ts'), join(d, 'tests/moved.test.ts'))), '');
  assert.equal(after((d) => { put(d, 'tests/a.test.ts', "test('AC-1 adds', () => {});\n"); put(d, 'tests/d.test.ts', "it('AC-2 subtracts', () => {});\n"); }), '');
});
test('removing or renaming away a test that existed at the task start is reported by name', () => {
  assert.match(after((d) => put(d, 'tests/a.test.ts', "test('AC-1 adds', () => {});\n")), /AC-2 subtracts/);
  assert.match(after((d) => unlinkSync(join(d, 'tests/test_b.py'))), /test_ac3_divides/);
  assert.match(after((d) => put(d, 'tests/c.rs', 'fn ac4_multiplies() {}\n')), /ac4_multiplies/);
});
test('newly skipped, focused or todo tests are reported', () => {
  for (const [file, body] of [
    ['tests/a.test.ts', JS.replace('test(', 'test.skip(')], ['tests/a.test.ts', JS.replace('it(', 'it.only(')],
    ['tests/a.test.ts', JS.replace("adds', ", "adds', { todo: true }, ")],
    ['tests/test_b.py', 'import pytest\n@pytest.mark.skip\n' + PY], ['tests/c.rs', '#[test]\n#[ignore]\nfn ac4_multiplies() {}\n'],
  ]) assert.match(after((d) => put(d, file, body)), /skipped, focused or todo/, body);
});
test('the inner loop fails an attempt that deletes an existing test, before the evaluator is paid', () => {
  const d = tmp();
  put(d, 'daylight.yaml', MIN_YAML + 'retries:\n  task: 1\n'); put(d, 'tests/old.test.ts', "test('AC-9 old behaviour', () => {});\n");
  sh(d, 'git init -q -b main'); commit(d, 'init');
  const stub = put(d, '../stub-' + Math.random().toString(36).slice(2), '#!/bin/bash\nif [[ "$*" == *daylight:evaluator* ]]; then echo \'{"result":"{\\"verdict\\":\\"pass\\",\\"criteria\\":[]}"}\'; else rm -f tests/old.test.ts; mkdir -p src; echo x > src/x.txt; echo \'{"result":"done"}\'; fi\n');
  chmodSync(stub, 0o755);
  put(d, 'plan.json', JSON.stringify({ tasks: [{ id: 't1', title: 't', acs: ['AC-1'], paths: ['src/'], deps: [], tdd: false }] }));
  const r = cli(['inner', 'run', '--plan', join(d, 'plan.json')], { cwd: d, env: { DAYLIGHT_CLAUDE: stub, DAYLIGHT_RUN: 'r1' } });
  assert.match(r.out, /escalated/);
  const e = events(d);
  assert.ok(e.some((x) => x.kind === 'x_tests_weakened' && x.task === 't1'));
  assert.ok(!e.some((x) => x.kind === 'x_dispatch' && x.role === 'evaluator'));
});
