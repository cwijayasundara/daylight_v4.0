import test from 'node:test';
import assert from 'node:assert/strict';
import { fastPlan, isFastPath } from '../src/plan.ts';
import { plannerPrompt } from '../src/pipeline.ts';

test('isFastPath: small + low tier + enabled only', () => {
  assert.equal(isFastPath({ size: 'small', tier: 'low' }, { fast_path: true }), true);
  assert.equal(isFastPath({ size: 'medium', tier: 'low' }, { fast_path: true }), false);
  assert.equal(isFastPath({ size: 'small', tier: 'medium' }, { fast_path: true }), false);
  assert.equal(isFastPath({ size: 'small', tier: 'low' }, { fast_path: false }), false);
});
test('fastPlan: one task covering every AC with broad non-protected paths', () => {
  const p = fastPlan('- **AC-1** a.\n- **AC-2** b.\n', 'Do it');
  assert.equal(p.tasks.length, 1); assert.deepEqual(p.tasks[0].acs, ['AC-1', 'AC-2']); assert.deepEqual(p.tasks[0].deps, []);
  assert.ok(p.tasks[0].paths.includes('src/') && p.tasks[0].paths.includes('tests/'));
});
test('fastPlan: the behaviour task may write scripts/, since [test] ACs often cover the smoke script', () => {
  const p = fastPlan('- **AC-1** [test] smoke.py exits 0 against a stub.\n- **AC-2** [run] docker compose up starts it.\n', 'Do it');
  assert.ok(p.tasks[0].paths.includes('scripts/'), 'behaviour task lacks scripts/');
});
test('the planner is told a behaviour task needs every path its ACs name', () => {
  assert.match(plannerPrompt('spec.md', 'daylight', ''), /paths must cover every file its ACs name/);
});
