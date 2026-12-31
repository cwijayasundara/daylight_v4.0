import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmp, put, events, MIN_YAML } from './helpers.ts';
import { runInner } from '../src/loop.ts';
import { resolveConfig } from '../src/config.ts';

test('a task branch that cannot be merged back is escalated with git\'s reason in the audit', async () => {
  const d = tmp();
  put(d, 'daylight.yaml', MIN_YAML + 'retries:\n  task: 1\n'); put(d, 'README.md', 'x');
  spawnSync('bash', ['-c', 'git init -q -b main && git add -A && git -c user.name=t -c user.email=t@t commit -qm init'], { cwd: d });
  put(d, 'src/same.txt', 'untracked file in the main checkout');
  const stub = put(d, '../stub-' + Math.random().toString(36).slice(2), '#!/bin/bash\nif [[ "$*" == *daylight:evaluator* ]]; then echo \'{"result":"{\\"verdict\\":\\"pass\\",\\"criteria\\":[]}"}\'; else mkdir -p src; echo task > src/same.txt; echo \'{"result":"done"}\'; fi\n');
  chmodSync(stub, 0o755);
  const old = { ...process.env };
  Object.assign(process.env, { DAYLIGHT_CLAUDE: stub, DAYLIGHT_RUN: 'r1' });
  try {
    const status = await runInner(d, [{ id: 't1', title: 't', acs: ['AC-1'], paths: ['src/'], deps: [], tdd: false }], resolveConfig(d), { integrate: true });
    assert.equal(status.t1, 'escalated');
    const e = events(d).find((x) => x.kind === 'x_integrate_failed');
    assert.equal(e?.task, 't1'); assert.match(e.error, /same\.txt/);
  } finally { process.env = old; }
});
