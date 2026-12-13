// Shared stubbed-pipeline fixture: a fake claude CLI, a fake docker, and a tiny repo with a two-module PRD.
import { readFileSync, existsSync, chmodSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { tmp, put, PLUGIN } from './helpers.ts';

export const STUB = "#!/usr/bin/env node\nconst fs = require('fs'), cp = require('child_process');\nconst a = process.argv.slice(2), prompt = a[a.indexOf('-p') + 1] || '';\nconst log = (r) => fs.appendFileSync(process.env.STUB_LOG, r + '\\n');\nconst out = (o) => process.stdout.write(JSON.stringify({ result: typeof o === 'string' ? o : JSON.stringify(o), usage: { input_tokens: 100, output_tokens: 10 }, total_cost_usd: 0.01 }));\nconst cleanEnv = () => { const e = { ...process.env }; delete e.NODE_TEST_CONTEXT; return e; };\nconst reviewFail = (k) => { log(k); process.stdout.write('{\"is_error\":true,\"result\":\"\"}'); };\nif (process.env.STUB_REVIEW_FAIL === 'full' && (prompt.startsWith('/code-review') || (prompt.startsWith('Review the complete candidate in') && prompt.includes('correctness bugs')))) reviewFail('review');\nelse if (process.env.STUB_REVIEW_FAIL === 'fix' && prompt.startsWith('Review the changes in')) reviewFail('fixreview');\nelse if (prompt.startsWith('Review the changes in')) { log('fixreview'); out('[]'); }\nelse if ((prompt.startsWith('/code-review') || (prompt.startsWith('Review the complete candidate in') && prompt.includes('correctness bugs'))) && process.env.STUB_FINDING) { log('review'); out('[{\"file\":\"src/a/t1.ts\",\"line\":1,\"summary\":\"off by one\",\"severity\":\"important\"}]'); }\nelse if ((prompt.startsWith('/code-review') || (prompt.startsWith('Review the complete candidate in') && prompt.includes('correctness bugs'))) || prompt.startsWith('/security-review') || prompt.startsWith('Review the complete candidate in')) { log('review'); out('[]'); }\nelse if (a.includes('daylight:generator')) {\n  const id0 = (prompt.match(/^Task (\\w+):/) || [])[1]; if (process.env.STUB_BREAK === id0) { log('generator:' + id0 + ':broken'); out('done'); process.exit(0); }\n  const id = (prompt.match(/^Task (\\w+):/) || [])[1], fx = !/^fix/.test(id || '') ? undefined : process.env.STUB_NOTAG ? 'untagged' : (prompt.match(/\\[(FIX-[0-9a-f]{8})\\]/) || [])[1], ac = fx || (prompt.match(/Acceptance criteria: (AC-\\d+)/) || [])[1], d = id === 't1' ? 'a' : 'b';\n  fs.mkdirSync('tests', { recursive: true });\n  const fixing = /^fix/.test(id), mod = fixing ? 'a/t1' : d + '/' + id, sym = fixing ? id : 'v';\n  fs.writeFileSync('tests/' + id + '.test.ts', \"import test from 'node:test';\\nimport assert from 'node:assert/strict';\\nimport * as M from '../src/\" + mod + \".ts';\\ntest('\" + ac + ' ' + id + \" works', () => assert.equal((M as any).\" + sym + \", 1));\\n\");\n  const git = (...x) => cp.spawnSync('git', ['-c', 'user.name=g', '-c', 'user.email=g@g', ...x], { encoding: 'utf8' });\n  const red = cp.spawnSync('node', [process.env.STUB_CLI, 'red', '--task', id, '--cmd', 'node --test tests/'], { encoding: 'utf8', env: cleanEnv() });\n  log('generator:' + id + ':red=' + red.status);\n  git('add', '-A'); git('commit', '-q', '-m', 'test: failing tests for ' + ac);\n  if (fixing) fs.appendFileSync('src/a/t1.ts', 'export const ' + id + ' = 1;\\n'); else { fs.mkdirSync('src/' + d, { recursive: true }); fs.writeFileSync('src/' + d + '/' + id + '.ts', 'export const v = 1;\\n'); }\n  if (prompt.includes('Run-ready docs')) { log('docs:' + id); fs.writeFileSync('README.md', '# demo\\n\\n## Prerequisites\\nnode\\n\\n## Setup\\ncp .env_template .env\\n\\n## Run\\nnode src\\n\\n## Test\\nnode --test\\n'); fs.writeFileSync('ARCHITECTURE.md', '# A\\n\\n## Overview\\nt1 and t2\\n\\n## Components\\nx\\n\\n## Data flow\\nx\\n\\n## Configuration\\nx\\n\\n## Decisions\\nx\\n'); const cloudApp = fs.existsSync('daylight.yaml') && /runtime: cloud/.test(fs.readFileSync('daylight.yaml', 'utf8')); fs.writeFileSync('.env_template', cloudApp ? '# PORT: port the server listens on\\nPORT=\\n# BASE_URL: where the smoke script sends requests\\nBASE_URL=\\n' : '# no variables\\n'); if (cloudApp) fs.appendFileSync('README.md', '\\n## Configuration\\nPORT and BASE_URL\\n'); }\n  git('add', '-A'); git('commit', '-q', '-m', 'feat: implement ' + ac); out('done');\n}\nelse if (a.includes('daylight:evaluator')) { log('evaluator'); out({ verdict: 'pass', criteria: [] }); }\nelse if (a.includes('daylight:judge')) { log('judge'); out({ verdict: 'pass', criteria: [] }); }\nelse if (prompt.includes('design-rubric')) { log('gate1'); out({ decision: 'approve', scores: { testable: 5 }, feedback: '' }); }\nelse if (prompt.includes('daylight design skill')) {\n  log('design');\n  const dir = (prompt.match(/architecture\\.md in (\\S+?)\\.(?:\\s|$)/) || [])[1]; fs.mkdirSync(dir, { recursive: true });\n  fs.writeFileSync(dir + '/intent.md', '# Intent\\n\\n## Why\\nDemo.\\n\\n## Success criteria\\n- 95% of checks pass\\n');\n  fs.writeFileSync(dir + '/spec.md', '# Spec\\n\\n- **AC-1** module a returns 1 when imported.\\n' + (process.env.STUB_ONE_AC ? '' : '- **AC-2** module b returns 1 when imported.\\n'));\n  fs.writeFileSync(dir + '/architecture.md', '# Architecture\\n\\n### ADR-001 Plain modules\\n- **Status** accepted\\n- **Context** demo\\n- **Decision** plain modules\\n- **Consequences** none\\n\\n## NFR mapping\\n| NFR | Mechanism |\\n|---|---|\\n| NFR-1 | plain modules |\\n| NFR-2 | plain modules |\\n');\n  out('done');\n}\nelse if (prompt.includes('Write .daylight/plan.json')) {\n  log('plan'); fs.mkdirSync('.daylight', { recursive: true });\n  fs.writeFileSync('.daylight/plan.json', JSON.stringify({ tasks: [{ id: 't1', title: 'module a', acs: ['AC-1'], paths: ['src/a/'], deps: [], size: 'small' }, { id: 't2', title: 'module b', acs: ['AC-2'], paths: ['src/b/'], deps: [], size: 'small' }] }));\n  out('done');\n}\nelse if (prompt.includes('pr-rubric')) { log('gate2'); if (fs.existsSync('.daylight/pr-body.md')) fs.copyFileSync('.daylight/pr-body.md', process.env.STUB_LOG + '.gate2body'); out({ decision: 'approve', scores: { traceable: 5 }, feedback: '' }); }\nelse { log('unknown'); out('?'); }\n";
export const sh = (d: string, c: string) => spawnSync('bash', ['-c', c], { cwd: d, encoding: 'utf8' });
export const PRD = '# Demo\n\nBuild two modules.\n\n## Non-functional requirements\n- fast\n- small\n';

export function fixture(fast = false, patchYaml: (y: string) => string = (y) => y) {
  const d = tmp(), aux = tmp();
  put(d, 'prd.md', PRD); put(d, 'README.md', 'demo'); put(d, '.gitignore', '.daylight/\nready.flag\n');
  put(d, 'daylight.yaml', patchYaml('fast_path: ' + fast + '\ngates:\n  design: { approver: agent }\n  pr: { approver: agent, human_after_agent: false }\ndeploy:\n  target: local\n  health_timeout_s: 5\n  health_command: "test -f ready.flag"\n  smoke_command: "true"\nsensors:\n  required: [tests, secrets]\n  commands:\n    tests: "node --test tests/"\nretries:\n  task: 1\n  design: 2\n'));
  sh(d, 'git init -q -b main && git add -A && git -c user.name=t -c user.email=t@t commit -qm init');
  const claude = put(aux, 'claude-stub.cjs', STUB); chmodSync(claude, 0o755);
  const docker = put(aux, 'docker-stub', '#!/bin/bash\necho "$@" >> ' + join(aux, 'docker.log') + '\nif [[ "$*" == *" up "* ]]; then touch ready.flag; fi\n'); chmodSync(docker, 0o755);
  const log = join(aux, 'calls.log');
  const run = (args: string[] = [], run = 'e1', extra: Record<string, string> = {}) => {
    const env: Record<string, string> = { ...process.env, DAYLIGHT_RUN: run, DAYLIGHT_CLAUDE: claude, DAYLIGHT_DOCKER: docker, STUB_LOG: log, STUB_CLI: join(PLUGIN, 'src/cli.ts'), ...extra } as any;
    delete env.NODE_TEST_CONTEXT; delete env.DAYLIGHT_AUDIT_ROOT;
    const r = spawnSync('node', [join(PLUGIN, 'src/cli.ts'), 'run', 'prd.md', '--agents', ...args], { cwd: d, env, encoding: 'utf8', timeout: 240000 });
    let res: any = {}; try { res = JSON.parse(r.stdout.trim().split('\n').pop()!); } catch { /* keep empty */ }
    return { code: r.status, res, err: r.stderr, out: r.stdout };
  };
  const count = (k: string) => (existsSync(log) ? readFileSync(log, 'utf8').split('\n').filter((l) => l === k || l.startsWith(k + ':')).length : 0);
  const dl = (args: string[], run = 'e1', extra: Record<string, string> = {}) => {
    const env: Record<string, string> = { ...process.env, DAYLIGHT_RUN: run, DAYLIGHT_CLAUDE: claude, DAYLIGHT_DOCKER: docker, STUB_LOG: log, STUB_CLI: join(PLUGIN, 'src/cli.ts'), ...extra } as any;
    delete env.NODE_TEST_CONTEXT; delete env.DAYLIGHT_AUDIT_ROOT;
    const r = spawnSync('node', [join(PLUGIN, 'src/cli.ts'), ...args], { cwd: d, env, encoding: 'utf8', timeout: 240000 });
    return { code: r.status, out: r.stdout, err: r.stderr };
  };
  return { d, run, count, aux, dl };
}

export const GH_STUB = "#!/usr/bin/env node\nconst fs = require('fs'), cp = require('child_process'), path = require('path');\nconst a = process.argv.slice(2), aux = process.env.STUB_GH_DIR, bare = process.env.STUB_GH_BARE;\nfs.appendFileSync(path.join(aux, 'gh.log'), a.join(' ') + '\\n');\nconst git = (args, cwd) => cp.spawnSync('git', ['-c', 'user.name=g', '-c', 'user.email=g@g', ...args], { cwd, encoding: 'utf8' });\nconst opt = (k) => a[a.indexOf(k) + 1], die = (m) => { process.stderr.write(m + '\\n'); process.exit(1); };\nconst URL = 'https://github.com/o/r/pull/1', RUN = 'https://github.com/o/r/actions/runs/7/job/1';\nconst keepBody = () => fs.copyFileSync(opt('--body-file'), path.join(aux, 'pr-body.md'));\nconst remoteHead = (b) => git(['--git-dir', bare, 'rev-parse', 'refs/heads/' + b]).stdout.trim();\nconst cmd = a[0] + ' ' + a[1];\nif (cmd === 'pr create') { fs.writeFileSync(path.join(aux, 'pr-open'), ''); keepBody(); console.log(URL); }\nelse if (cmd === 'pr edit') keepBody();\nelse if (cmd === 'pr view' && opt('--json') === 'state,url') { if (!fs.existsSync(path.join(aux, 'pr-open'))) die('no pull requests found'); if (process.env.STUB_DROP_REVIEW_EVIDENCE) { const af = path.join(process.cwd(), '.daylight/audit', process.env.DAYLIGHT_RUN + '.jsonl'); fs.writeFileSync(af, fs.readFileSync(af, 'utf8').split('\\n').filter((l) => !(l.includes('\"kind\":\"x_review\"') && l.includes('\"review\":\"security-review\"'))).join('\\n')); } console.log(JSON.stringify({ state: process.env.STUB_PR_STATE || 'OPEN', url: URL })); }\nelse if (cmd === 'pr view') {\n  const head = remoteHead(a[2]), sf = path.join(aux, 'ci.json'), s = JSON.parse(fs.readFileSync(sf, 'utf8'));\n  if (!(head in s.heads)) { s.heads[head] = s.seq[Math.min(s.next, s.seq.length - 1)]; s.next++; fs.writeFileSync(sf, JSON.stringify(s)); }\n  const st = s.heads[head], run = (c) => [{ __typename: 'CheckRun', name: 'test', status: c ? 'COMPLETED' : 'IN_PROGRESS', conclusion: c, detailsUrl: RUN }];\n  if (st === 'error') die('HTTP 502');\n  console.log(JSON.stringify({ headRefOid: head, statusCheckRollup: Array.isArray(st) ? st.map((c) => ({ __typename: 'CheckRun', status: c.conclusion ? 'COMPLETED' : 'IN_PROGRESS', detailsUrl: RUN, ...c })) : st === 'none' ? [] : run(st === 'green' ? 'SUCCESS' : st === 'pending' ? null : 'FAILURE') }));\n}\nelse if (cmd === 'run list') console.log(JSON.stringify([{ status: 'completed', conclusion: 'success', name: 'ci', url: 'https://github.com/o/r/actions/runs/7' }]));\nelse if (cmd === 'run view') console.log('not ok 1 - t1 works\\n  expected 1, got 2');\nelse if (cmd === 'pr merge') {\n  const b = a[2];\n  if (opt('--match-head-commit') !== remoteHead(b)) die('head moved');\n  const w = fs.mkdtempSync(path.join(aux, 'merge-'));\n  for (const x of [['clone', '-q', bare, '.'], ['merge', '-q', '--squash', 'origin/' + b], ['commit', '-qm', 'squash ' + b], ['push', '-q', 'origin', 'main']]) { const r = git(x, w); if (r.status !== 0) die(r.stderr); }\n}\nelse die('gh stub: unexpected ' + a.join(' '));\n";

/** fixture() with a bare repo as origin and a gh stub. pr view reports the run branch's remote head with the next ciSequence entry
 *  (green, red, pending, error or none, or an explicit list of check runs {name, conclusion}; the last repeats), advancing once per new head; pr merge squash-merges into main through a temporary clone. */
export function remoteFixture(ciSequence: (string | { name: string; conclusion: string | null }[])[], patchYaml: (y: string) => string = (y) => y) {
  const f = fixture(false, (y) => patchYaml(y + 'ci: { poll_s: 0, appear_s: 0 }\n'));
  const bare = tmp(), aux = tmp();
  sh(bare, 'git init -q --bare -b main'); sh(f.d, 'git remote add origin ' + bare + ' && git push -q origin main');
  const gh = put(aux, 'gh-stub.cjs', GH_STUB); chmodSync(gh, 0o755);
  writeFileSync(join(aux, 'ci.json'), JSON.stringify({ seq: ciSequence, heads: {}, next: 0 }));
  const ghEnv = { DAYLIGHT_GH: gh, STUB_GH_DIR: aux, STUB_GH_BARE: bare };
  const run = (args: string[] = [], id = 'e1', extra: Record<string, string> = {}) => f.run(args, id, { ...ghEnv, ...extra });
  const body = () => (existsSync(join(aux, 'pr-body.md')) ? readFileSync(join(aux, 'pr-body.md'), 'utf8') : '');
  const ghLog = () => (existsSync(join(aux, 'gh.log')) ? readFileSync(join(aux, 'gh.log'), 'utf8') : '');
  return { ...f, run, bare, body, ghLog, ghAux: aux };
}

/** gh api for runtime: cloud. Pull requests, check runs (always green), a squash merge into the bare main, and for the merge commit a ci run plus a
 *  deploy-cloudrun.yml run (STUB_DEPLOY: success or failure) whose job log prints DAYLIGHT_URL= on success. STUB_BREAK_STATE=<bare state repo>: reading the
 *  merge commit's runs breaks that repo, so only the final state save fails. */
export const REST_GH_STUB = String.raw`#!/usr/bin/env node
const fs = require('fs'), cp = require('child_process'), path = require('path');
const a = process.argv.slice(2), aux = process.env.STUB_GH_DIR, bare = process.env.STUB_GH_BARE, dep = process.env.STUB_DEPLOY || 'success';
fs.appendFileSync(path.join(aux, 'gh.log'), a.join(' ') + '\n');
const git = (args, cwd) => cp.spawnSync('git', ['-c', 'user.name=g', '-c', 'user.email=g@g', ...args], { cwd, encoding: 'utf8' });
const out = (v) => console.log(JSON.stringify(v)), die = (m) => { out({ message: m }); process.stderr.write('gh: ' + m + '\n'); process.exit(1); };
const sf = path.join(aux, 'rest.json'), s = fs.existsSync(sf) ? JSON.parse(fs.readFileSync(sf, 'utf8')) : {}, keep = () => fs.writeFileSync(sf, JSON.stringify(s));
const field = (k) => { for (let i = 0; i < a.length - 1; i++) if ((a[i] === '-f' || a[i] === '-F') && a[i + 1].startsWith(k + '=')) return a[i + 1].slice(k.length + 1); };
const method = a.includes('--method') ? a[a.indexOf('--method') + 1] : 'GET', p = a.find((x) => x.startsWith('repos/')) || '';
const remoteHead = (b) => git(['--git-dir', bare, 'rev-parse', 'refs/heads/' + b]).stdout.trim();
const RUN = 'https://github.com/o/r/actions/runs/', body = () => { const b = field('body'); if (b) fs.copyFileSync(b.slice(1), path.join(aux, 'pr-body.md')); };
const pr = () => ({ number: 1, state: s.merged ? 'closed' : 'open', merged_at: s.merged ? '2026-12-13' : null, merge_commit_sha: s.merged || null, updated_at: '2026-12-13', html_url: 'https://github.com/o/r/pull/1', head: { sha: remoteHead(s.branch) } });
let m;
if (method === 'POST' && /^repos\/o\/r\/pulls$/.test(p)) { s.branch = field('head'); keep(); body(); out({ html_url: 'https://github.com/o/r/pull/1' }); }
else if (/^repos\/o\/r\/pulls\?/.test(p)) out(s.branch ? [pr()] : []);
else if (method === 'PATCH') { body(); out({}); }
else if (method === 'PUT' && /pulls\/1\/merge$/.test(p)) {
  if (field('sha') !== remoteHead(s.branch)) die('Head branch was modified. Review and try the merge again.');
  const w = fs.mkdtempSync(path.join(aux, 'merge-'));
  for (const x of [['clone', '-q', bare, '.'], ['merge', '-q', '--squash', 'origin/' + s.branch], ['commit', '-qm', 'squash ' + s.branch], ['push', '-q', 'origin', 'main']]) { const r = git(x, w); if (r.status !== 0) die(r.stderr); }
  s.merged = remoteHead('main'); keep(); out({ merged: true, sha: s.merged });
}
else if (/\/check-runs/.test(p)) out({ check_runs: [{ name: 'test', status: 'completed', conclusion: 'success', html_url: RUN + '7' }] });
else if (/\/status$/.test(p)) out({ statuses: [] });
else if ((m = p.match(/actions\/runs\?head_sha=(\w+)/))) {
  if (process.env.STUB_BREAK_STATE && m[1] === s.merged && fs.existsSync(path.join(process.env.STUB_BREAK_STATE, 'objects'))) fs.renameSync(path.join(process.env.STUB_BREAK_STATE, 'objects'), path.join(process.env.STUB_BREAK_STATE, 'objects.gone')); // the state repo stops taking pushes once the run is merged
  const ci = { id: 7, name: 'ci', status: 'completed', conclusion: 'success', html_url: RUN + '7', path: '.github/workflows/ci.yml', head_branch: 'x' };
  out({ workflow_runs: m[1] === s.merged ? [{ ...ci, id: 8, html_url: RUN + '8' }, { id: 9, name: 'deploy', status: 'completed', conclusion: dep, html_url: RUN + '9', path: '.github/workflows/deploy-cloudrun.yml', head_branch: 'main' }] : [ci] });
}
else if ((m = p.match(/actions\/runs\/(\d+)\/jobs/))) out({ jobs: [{ id: Number(m[1]) * 10 + 1, conclusion: m[1] === '9' ? dep : 'success' }] });
else if (/actions\/jobs\/91\/logs/.test(p)) process.stdout.write(dep === 'success' ? '2026-12-13T00:00:00Z Run echo "DAYLIGHT_URL=$URL"\n2026-12-13T00:00:01Z DAYLIGHT_URL=https://app-abc.a.run.app\n' : '2026-12-13T00:00:00Z deploying\n2026-12-13T00:00:01Z ERROR: Permission denied on Cloud Run service app\n');
else die('rest gh stub: unexpected ' + a.join(' '));
`;

/** fixture() in runtime: cloud with deploy.target remote, a bare origin, a state repo (stateRemote overrides it) and the REST gh stub. */
export function cloudFixture(patchYaml: (y: string) => string = (y) => y, stateRemote?: string) {
  const state = tmp(); sh(state, 'git init -q --bare');
  const f = fixture(false, (y) => patchYaml(y.replace('target: local', 'target: remote\n  mode: service\n  remote: { workflow: deploy-cloudrun.yml, timeout_s: 5 }') + 'runtime: cloud\nstate:\n  remote: ' + (stateRemote ?? state) + '\ngithub:\n  repo: o/r\nci: { poll_s: 0, appear_s: 0 }\n'));
  const bare = tmp(), aux = tmp();
  sh(bare, 'git init -q --bare -b main'); sh(f.d, 'git remote add origin ' + bare + ' && git push -q origin main');
  const gh = put(aux, 'gh-stub.cjs', REST_GH_STUB); chmodSync(gh, 0o755);
  const ghEnv = { DAYLIGHT_GH: gh, STUB_GH_DIR: aux, STUB_GH_BARE: bare };
  const run = (args: string[] = [], id = 'e1', extra: Record<string, string> = {}) => f.run(args, id, { ...ghEnv, ...extra });
  const dl = (args: string[], id = 'e1', extra: Record<string, string> = {}) => f.dl(args, id, { ...ghEnv, ...extra });
  const read = (p: string) => (existsSync(p) ? readFileSync(p, 'utf8') : '');
  return { ...f, run, dl, bare, state, ghLog: () => read(join(aux, 'gh.log')), dockerLog: () => read(join(f.aux, 'docker.log')) };
}
