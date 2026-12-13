import test from 'node:test';
import assert from 'node:assert/strict';
import { tmp, put, MIN_YAML } from './helpers.ts';
import { resolveConfig, validate } from '../src/config.ts';
import { cloudPreflight } from '../src/preflight.ts';
import { doctor } from '../src/doctor.ts';

const MIN = { gates: { design: { approver: 'human' }, pr: { approver: 'agent' } }, deploy: { target: 'local' } };
const resolved = (yaml: string) => { const d = tmp(); put(d, 'daylight.yaml', yaml); return resolveConfig(d); };
const repoWithCompose = (yml: string) => { const d = tmp(); put(d, 'docker-compose.yml', yml); return d; };

test('runtime defaults to local and validates', () => {
  assert.equal(resolved(MIN_YAML).runtime, 'local');
  assert.deepEqual(validate({ ...MIN, runtime: 'cloud', deploy: { target: 'remote' } }), []);
  assert.ok(validate({ ...MIN, runtime: 'moon' }).length);
  assert.equal(resolved(MIN_YAML).deploy.remote.workflow, 'deploy-cloudrun.yml');
  assert.equal(resolved(MIN_YAML).deploy.remote.timeout_s, 1200);
  assert.equal(resolved(MIN_YAML).deploy.remote.url_output, 'log-line');
  assert.deepEqual(validate({ ...MIN, state: { remote: 'https://github.com/o/r-daylight-state.git' }, github: { repo: 'o/r' } }), []);
  assert.ok(validate({ ...MIN, github: { repo: 'not-a-slug' } }).length);
});
test('cloudPreflight refuses misconfigured cloud runs', () => {
  const d = repoWithCompose('services:\n  app:\n    build: .\n');
  const cfg = { runtime: 'cloud', deploy: { target: 'remote', mode: 'service', compose_file: 'docker-compose.yml' } };
  assert.deepEqual(cloudPreflight(d, cfg, { DAYLIGHT_RUN: 'r1' }), []);
  assert.match(cloudPreflight(d, cfg, {}).join(), /DAYLIGHT_RUN/);
  assert.match(cloudPreflight(d, { ...cfg, deploy: { ...cfg.deploy, target: 'local' } }, { DAYLIGHT_RUN: 'r1' }).join(), /deploy.target must be remote/);
  assert.match(cloudPreflight(d, { ...cfg, deploy: { ...cfg.deploy, mode: 'job' } }, { DAYLIGHT_RUN: 'r1' }).join(), /job/);
  const two = repoWithCompose('services:\n  app:\n    build: .\n  db:\n    image: postgres\n');
  assert.match(cloudPreflight(two, cfg, { DAYLIGHT_RUN: 'r1' }).join(), /exactly one service/);
  assert.deepEqual(cloudPreflight(tmp(), cfg, { DAYLIGHT_RUN: 'r1' }), []); // missing compose is created later by delivery
});
test('cloudPreflight: a malformed compose file or a non-map services value is an error, not a throw', () => {
  const cfg = { runtime: 'cloud', deploy: { target: 'remote', mode: 'service', compose_file: 'docker-compose.yml' } };
  const bad = repoWithCompose('services:\n  app: [unclosed\n');
  let errs: string[] = [];
  assert.doesNotThrow(() => { errs = cloudPreflight(bad, cfg, { DAYLIGHT_RUN: 'r1' }); });
  assert.match(errs.join(), /docker-compose\.yml is not valid YAML/);
  assert.match(cloudPreflight(repoWithCompose('services:\n  - app\n'), cfg, { DAYLIGHT_RUN: 'r1' }).join(), /services in docker-compose\.yml must be a map .*a list/);
  assert.match(cloudPreflight(repoWithCompose('services: web\n'), cfg, { DAYLIGHT_RUN: 'r1' }).join(), /must be a map .*string/);
});
test('doctor warns when CLAUDE_CODE_REMOTE is set but runtime is local', () => {
  const d = tmp(); put(d, 'daylight.yaml', MIN_YAML);
  assert.match(doctor(d, { CLAUDE_CODE_REMOTE: 'true' } as any).warning ?? '', /CLAUDE_CODE_REMOTE is set but runtime is local/);
  assert.equal(doctor(d, {} as any).warning, undefined);
  const c = tmp(); put(c, 'daylight.yaml', MIN_YAML + 'runtime: cloud\n');
  assert.equal(doctor(c, { CLAUDE_CODE_REMOTE: 'true' } as any).warning, undefined);
});
