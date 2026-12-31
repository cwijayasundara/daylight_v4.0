import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fixTaskPaths } from '../src/pipeline.ts';

test('a fix task may edit every planned task path, not only the src/ defaults', () => {
  const p = fixTaskPaths([{ paths: ['knowledge/', 'tests/'] }, { paths: ['Dockerfile', 'skills/'] }, {}]);
  for (const x of ['knowledge/', 'skills/', 'src/', 'tests/', 'scripts/', 'Dockerfile', 'README.md']) assert.ok(p.includes(x), x);
  assert.equal(p.length, new Set(p).size, 'no duplicates');
});
