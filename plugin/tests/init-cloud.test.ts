import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, chmodSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { parse } from 'yaml';
import { tmp, put, cli, MIN_YAML } from './helpers.ts';

const init = (args: string[]) => {
  const d = tmp(), log = join(d, 'gh.log');
  spawnSync('git', ['init', '-q', '-b', 'main'], { cwd: d });
  chmodSync(put(d, '.stub/gh', '#!/bin/bash\necho "$@" >> ' + log + '\n'), 0o755);
  const r = cli(['init', '--stack', 'python', '--gates', '0', ...args], { cwd: d, env: { DAYLIGHT_GH: join(d, '.stub/gh') } });
  assert.equal(r.code, 0, r.err + r.out);
  return { d, gh: () => { try { return readFileSync(log, 'utf8'); } catch { return ''; } }, yaml: () => parse(readFileSync(join(d, 'daylight.yaml'), 'utf8')) };
};

test('init --github creates a private repo by default', () => assert.match(init(['--github']).gh(), /repo create .* --private --source=\. --remote=origin/));
test('init --github --visibility public creates a public repo', () => {
  const g = init(['--github', '--visibility', 'public']).gh();
  assert.match(g, /repo create .* --public --source=\. --remote=origin/); assert.doesNotMatch(g, /--private/);
});
test('init --runtime cloud writes runtime cloud and a remote deploy target', () => {
  const y = init(['--runtime', 'cloud']).yaml();
  assert.equal(y.runtime, 'cloud'); assert.equal(y.deploy.target, 'remote'); assert.ok(y.deploy.smoke_command);
});
test('init --runtime cloud leaves an existing daylight.yaml alone and says what to set', () => {
  const d = tmp(); put(d, 'daylight.yaml', MIN_YAML);
  const r = cli(['init', '--stack', 'python', '--gates', '0', '--runtime', 'cloud'], { cwd: d });
  assert.equal(r.code, 0, r.err + r.out);
  assert.match(r.out, /runtime not applied.*runtime: cloud and deploy\.target: remote/);
  assert.equal(readFileSync(join(d, 'daylight.yaml'), 'utf8'), MIN_YAML);
});
test('init without --runtime stays local', () => {
  const y = init([]).yaml();
  assert.equal(y.runtime, undefined); assert.equal(y.deploy.target, 'local');
});
