import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, chmodSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmp, put } from './helpers.ts';
import { cliGitHub, github } from '../src/github.ts';

/** A bash gh that logs its arguments and prints out.txt (or fails with boom on stderr when a file named fail exists). */
async function withGh<T>(fn: (g: { dir: string; out: (s: string) => void; fail: () => void; args: () => string }) => T | Promise<T>): Promise<T> {
  const dir = tmp(), log = join(dir, 'args.log');
  const gh = put(dir, 'gh', '#!/bin/bash\necho "$@" >> ' + log + '\nif [ -f ' + dir + '/fail ]; then echo boom >&2; exit 1; fi\ncat ' + dir + '/out.txt 2>/dev/null\n');
  chmodSync(gh, 0o755);
  const old = process.env.DAYLIGHT_GH; process.env.DAYLIGHT_GH = gh;
  try { return await fn({ dir, out: (s) => { put(dir, 'out.txt', s); }, fail: () => { put(dir, 'fail', '1'); }, args: () => (existsSync(log) ? readFileSync(log, 'utf8') : '') }); }
  finally { if (old === undefined) delete process.env.DAYLIGHT_GH; else process.env.DAYLIGHT_GH = old; }
}

test('cliGitHub calls gh with today\'s arguments and parses the output', () => withGh((g) => {
  const gh = cliGitHub(g.dir);
  g.out(JSON.stringify({ state: 'OPEN', url: 'https://github.com/o/r/pull/9' }));
  assert.deepEqual(gh.findPr('b'), { ok: true, value: { number: 9, state: 'OPEN', url: 'https://github.com/o/r/pull/9', headSha: '' } });
  g.out('https://github.com/o/r/pull/9\n');
  assert.deepEqual(gh.createPr({ base: 'main', head: 'b', title: 'T', bodyFile: 'f.md' }), { ok: true, value: { url: 'https://github.com/o/r/pull/9' } });
  assert.equal(gh.editPrBody('b', 'f.md').ok, true);
  assert.equal(gh.mergePr('b', 'abc').ok, true);
  g.out(JSON.stringify({ headRefOid: 'abc', statusCheckRollup: [{ name: 'x' }] }));
  assert.deepEqual(gh.checkRollup('b'), { ok: true, value: { headSha: 'abc', rollup: [{ name: 'x' }] } });
  g.out(JSON.stringify([{ status: 'completed', conclusion: 'success', name: 'ci', url: 'https://github.com/o/r/actions/runs/7' }]));
  assert.deepEqual(gh.runsForCommit('abc'), { ok: true, value: [{ id: '7', name: 'ci', status: 'completed', conclusion: 'success', url: 'https://github.com/o/r/actions/runs/7' }] });
  g.out('log text\n');
  assert.deepEqual(gh.failedLog('7'), { ok: true, value: 'log text\n' });
  g.out(JSON.stringify({ title: 't', body: 'b', number: 3, url: 'iu' }));
  assert.deepEqual(gh.issue('iu'), { ok: true, value: { title: 't', body: 'b', number: 3, url: 'iu' } });
  assert.deepEqual(g.args().trim().split('\n'), [
    'pr view b --json state,url',
    'pr create --base main --head b --title T --body-file f.md',
    'pr edit b --body-file f.md',
    'pr merge b --squash --delete-branch --match-head-commit abc',
    'pr view b --json headRefOid,statusCheckRollup',
    'run list --commit abc --json status,conclusion,name,url',
    'run view 7 --log-failed',
    'issue view iu --json title,body,number,url',
  ]);
}));

test('cliGitHub returns the stderr of a failing gh, and an error for output that is not JSON', () => withGh((g) => {
  const gh = cliGitHub(g.dir);
  g.out('not json');
  assert.deepEqual(gh.runsForCommit('abc'), { ok: false, error: 'gh did not print a JSON list' });
  assert.deepEqual(gh.checkRollup('b'), { ok: false, error: 'gh did not print JSON' });
  g.fail();
  for (const r of [gh.findPr('b'), gh.createPr({ base: 'm', head: 'b', title: 't', bodyFile: 'f' }), gh.editPrBody('b', 'f'), gh.mergePr('b', 'a'), gh.checkRollup('b'), gh.runsForCommit('a'), gh.failedLog('1'), gh.issue('u')]) {
    assert.equal(r.ok, false);
    assert.match((r as any).error, /boom/);
  }
}));

test('github(cwd) with an invalid daylight.yaml falls back to the local transport without throwing', () => {
  const d = tmp(); put(d, 'daylight.yaml', 'runtime: [unclosed\n  : bad');
  assert.equal(typeof github(d).findPr, 'function');
  put(d, 'daylight.yaml', 'runtime: nonsense\n');
  assert.equal(typeof github(d).findPr, 'function');
});

test('github(cwd, runtime) returns a transport for both runtimes', () => {
  for (const rt of ['local', 'cloud', undefined] as const) assert.equal(typeof github(tmp(), rt).findPr, 'function');
});
