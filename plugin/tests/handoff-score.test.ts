// Sampled advisory scoring of review-ready handoffs: stubbed scorer, never a change to result, approval or CI.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync, writeFileSync, chmodSync } from 'node:fs';
import { join } from 'node:path';
import { events, tmp, put } from './helpers.ts';
import { remoteFixture } from './pipelinelib.ts';
import { sampleBucket, parseScore, scorePrompt } from '../src/handoff-score.ts';
import { summarize } from '../src/pipeline.ts';
import { reflect } from '../src/reflect.ts';
import { append, auditFile } from '../src/lib/events.ts';

const WRAP = "#!/usr/bin/env node\nconst fs = require('fs'), a = process.argv.slice(2), prompt = a[a.indexOf('-p') + 1] || '';\nif (!prompt.startsWith('Score the review-ready handoff')) require(process.env.STUB_ORIG);\nelse {\n  fs.appendFileSync(process.env.STUB_SCORE_LOG, prompt.length + '\\n'); fs.writeFileSync(process.env.STUB_SCORE_LOG + '.prompt', prompt);\n  const m = process.env.STUB_SCORE, id = (prompt.match(/\"id\":\"(e\\d+)\"/) || [])[1], out = (r) => process.stdout.write(JSON.stringify({ result: r, usage: { input_tokens: 5, output_tokens: 5 }, total_cost_usd: 0.02 }));\n  if (m === 'exit') { out(JSON.stringify({ label: 'insufficient', citations: [id] })); process.stderr.write('boom'); process.exit(1); }\n  else if (m === 'budget') { process.stdout.write('{\"is_error\":true,\"subtype\":\"error_max_budget_usd\",\"total_cost_usd\":1}'); process.exit(1); }\n  else if (m === 'hang') setInterval(() => {}, 1000);\n  else if (m === 'bigcite') out(JSON.stringify({ label: 'insufficient', citations: ['e1', 'ghp_' + 'a'.repeat(36) + 'Z'.repeat(50000), 'e22', 'e333', 'e4444', 'e55555', 'e666666', 'e7777777'] }));\n  else if (m === 'bigerr') { process.stdout.write(JSON.stringify({ is_error: true, errors: ['ghp_' + 'b'.repeat(36) + ' ' + 'Y'.repeat(50000)] }), () => process.exit(1)); }\n  else if (m === 'malformed') out('looks fine to me');\n  else if (m === 'unknown') out(JSON.stringify({ label: 'insufficient', citations: ['e9999'] }));\n  else out(JSON.stringify({ label: m, citations: [id] }));\n}\n";
const inBucket = (want: boolean) => { for (let i = 0; i < 1000; i++) if ((sampleBucket('s' + i) === 0) === want) return 's' + i; throw new Error('no run ID in bucket ' + want + ' within 1000 tries'); };
const IN = inBucket(true), OUT = inBucket(false);
const on = (y: string) => y.replace('ci: {', 'ci: { required_checks: [test],') + 'scoring: { handoff_enabled: true }\n';
const slow = (y: string) => on(y).replace('handoff_enabled: true', 'handoff_enabled: true, timeout_s: 1');
const off = (y: string) => y.replace('ci: {', 'ci: { required_checks: [test],');

function setup(patch = on) {
  const f = remoteFixture(['green'], patch); const log = join(f.aux, 'score.log');
  const wrap = put(f.aux, 'wrap.cjs', WRAP); chmodSync(wrap, 0o755);
  const run = (mode: string, id: string, args: string[] = []) => f.run(['--handoff', 'pr', ...args], id, { DAYLIGHT_CLAUDE: wrap, STUB_ORIG: join(f.aux, 'claude-stub.cjs'), STUB_SCORE: mode, STUB_SCORE_LOG: log });
  const calls = () => (existsSync(log) ? readFileSync(log, 'utf8').split('\n').filter(Boolean).length : 0);
  const lessons = (id: string) => JSON.parse(readFileSync(join(f.d, '.daylight/lessons', id + '.json'), 'utf8')).lessons;
  return { f, run, calls, lessons, prompt: () => readFileSync(log + '.prompt', 'utf8') };
}
const scores = (d: string, id: string) => events(d, id).filter((e) => e.kind === 'x_handoff_score');

test('the sample is one deterministic bucket in ten, by run ID', () => {
  assert.equal(sampleBucket('s7'), sampleBucket('s7'));
  const hits = Array.from({ length: 2000 }, (_, i) => sampleBucket('run-' + i)).filter((b) => b === 0).length;
  assert.ok(hits > 120 && hits < 280, 'about one in ten: ' + hits);
  assert.ok(sampleBucket('anything') >= 0 && sampleBucket('anything') < 10);
});

test('a scorer answer needs a label and citations that all name supplied events', () => {
  assert.deepEqual(parseScore('{"label":"sufficient","citations":["e1"]}', ['e1', 'e2']).score, { label: 'sufficient', citations: ['e1'] });
  for (const bad of ['no json', '{"label":"maybe","citations":["e1"]}', '{"label":"sufficient","citations":[]}', '{"label":"sufficient"}', '{"label":"insufficient","citations":["e1","e7"]}', '{"label":"insufficient","citations":[1]}'])
    assert.ok(parseScore(bad, ['e1', 'e2']).error, bad);
});

test('enabled and sampled: an insufficient score with a valid citation records one cited lesson and survives repeated resume', () => {
  const s = setup(); const r = s.run('insufficient', IN); assert.equal(r.res.stage, 'review-ready', JSON.stringify(r.res) + r.err.slice(-1500));
  const sc = scores(s.f.d, IN); assert.equal(sc.length, 1); const ids = new Set(events(s.f.d, IN).map((e) => e.id));
  assert.equal(sc[0].available, true); assert.equal(sc[0].label, 'insufficient'); assert.equal(sc[0].head, JSON.parse(readFileSync(join(s.f.d, '.daylight/handoff.json'), 'utf8')).headSha);
  assert.ok(sc[0].citations.length > 0 && sc[0].citations.every((c: string) => ids.has(c)));
  assert.ok(events(s.f.d, IN).some((e) => e.kind === 'x_usage' && e.phase === 'handoff_score' && e.model === 'claude-sonnet-5-5'));
  const p = s.prompt(); assert.ok(p.length < 30000); assert.match(p, /sufficient/);
  const hq = () => s.lessons(IN).filter((l: any) => l.category === 'handoff_quality');
  assert.equal(hq().length, 1); assert.deepEqual(hq()[0].events.slice(1), sc[0].citations); assert.equal(hq()[0].events[0], sc[0].id);
  for (let i = 0; i < 2; i++) { const again = s.run('insufficient', IN, ['--resume']); assert.equal(again.res.stage, 'review-ready', JSON.stringify(again.res)); }
  assert.equal(s.calls(), 1); assert.equal(scores(s.f.d, IN).length, 1); assert.equal(hq().length, 1);
});

test('a sufficient score records no lesson', () => {
  const s = setup(); assert.equal(s.run('sufficient', IN).res.stage, 'review-ready');
  assert.equal(scores(s.f.d, IN)[0].label, 'sufficient'); assert.equal(s.lessons(IN).filter((l: any) => l.category === 'handoff_quality').length, 0);
});

test('disabled, or outside the sample: no scorer call, no score event, and reflection still runs', () => {
  const a = setup(off); assert.equal(a.run('insufficient', IN).res.stage, 'review-ready'); assert.equal(a.calls(), 0); assert.equal(scores(a.f.d, IN).length, 0); assert.deepEqual(a.lessons(IN).filter((l: any) => l.category === 'handoff_quality'), []);
  const b = setup(); assert.equal(b.run('insufficient', OUT).res.stage, 'review-ready'); assert.equal(b.calls(), 0); assert.equal(scores(b.f.d, OUT).length, 0); assert.ok(Array.isArray(b.lessons(OUT)));
});

test('unknown citation, malformed output, nonzero exit or a budget stop: unavailable, the handoff is untouched and no lesson', () => {
  for (const mode of ['unknown', 'malformed', 'exit', 'budget']) {
    const s = setup(); const r = s.run(mode, IN); assert.equal(r.res.stage, 'review-ready', mode + JSON.stringify(r.res) + r.err.slice(-1500)); assert.equal(r.code, 0, mode);
    const sc = scores(s.f.d, IN); assert.equal(sc.length, 1, mode); assert.equal(sc[0].available, false, mode); assert.ok(sc[0].reason, mode); assert.equal(sc[0].label, undefined, mode);
    assert.ok(existsSync(join(s.f.d, '.daylight/handoff.json')), mode); assert.equal(events(s.f.d, IN).filter((e) => e.kind === 'x_review_ready').length, 1, mode);
    assert.equal(s.lessons(IN).filter((l: any) => l.category === 'handoff_quality').length, 0, mode);
    s.run(mode, IN, ['--resume']); assert.equal(s.calls(), 1, mode + ': an unavailable outcome is not retried at the same head');
  }
});

test('the audit log keeps neither a secret nor the bulk of an oversized citation or error', () => {
  for (const mode of ['bigcite', 'bigerr']) {
    const s = setup(); const r = s.run(mode, IN); assert.equal(r.res.stage, 'review-ready', mode + r.err.slice(-800));
    const sc = scores(s.f.d, IN)[0]; assert.equal(sc.available, false, mode); assert.ok(String(sc.reason).length <= 260, mode + ' reason length ' + sc.reason.length); if (mode === 'bigerr') assert.ok(sc.reason.length >= 150 && sc.reason.includes('[REDACTED]'), 'the error detail is kept, redacted and cut: ' + sc.reason.slice(0, 40));
    const raw = readFileSync(auditFile(s.f.d, IN), 'utf8'); assert.ok(!/ghp_[A-Za-z0-9]{20}/.test(raw), mode + ': no token in the log'); assert.ok(raw.length < 200000 && !/Z{200}|Y{200}/.test(raw), mode + ': no bulk');
    if (mode === 'bigcite') assert.match(sc.reason, /^8 unknown citations: e1?,?/), assert.ok(!sc.reason.includes('ghp_'));
  }
});

test('parseScore reports at most five well-formed ids and a count', () => {
  const e = parseScore(JSON.stringify({ label: 'sufficient', citations: ['x'.repeat(5000), 'e1', 'e2', 'e3', 'e4', 'e5', 'e6', 'e7'] }), []).error!;
  assert.ok(e.length < 100, e); assert.match(e, /8 unknown citations/); assert.ok(!e.includes('xxx'));
  assert.equal(e.split(',').length, 5);
});

test('a hung scorer is killed after scoring.timeout_s and recorded as unavailable; the handoff is still review-ready', () => {
  const s = setup(slow); const t0 = Date.now(); const r = s.run('hang', IN); assert.equal(r.res.stage, 'review-ready', JSON.stringify(r.res) + r.err.slice(-800)); assert.ok(Date.now() - t0 < 60000);
  const sc = scores(s.f.d, IN); assert.equal(sc.length, 1); assert.deepEqual([sc[0].available, sc[0].reason], [false, 'scorer timed out']);
  assert.ok(existsSync(join(s.f.d, '.daylight/handoff.json')));
});

test('the scorer spend lands in its own handoff_score row of the run summary', () => {
  const s = setup(); assert.equal(s.run('sufficient', IN).res.stage, 'review-ready');
  const row = summarize(auditFile(s.f.d, IN)).phases.find((p: any) => p.phase === 'handoff_score'); assert.ok(row, 'a handoff_score phase row');
  assert.deepEqual(events(s.f.d, IN).filter((e) => e.kind === 'phase' && e.name === 'handoff_score').map((e) => e.status), ['start', 'end']); assert.equal(row.cost_usd, 0.02); assert.deepEqual(row.tokens['claude-sonnet-5-5'], { in: 5, out: 5 });
  const a = setup(off); a.run('sufficient', IN); assert.ok(!summarize(auditFile(a.f.d, IN)).phases.some((p: any) => p.phase === 'handoff_score'), 'no row when nothing was scored');
});

test('the scorer prompt carries bounded, redacted evidence', () => {
  const tok = 'ghp_' + 'c'.repeat(36), body = 'intro ' + tok + ' ' + 'p'.repeat(12000) + ' tail ' + tok;
  const p = scorePrompt('h1', ['{"id":"e1"}'], body); assert.ok(!p.includes(tok) && !p.includes('ghp_'), 'token redacted'); assert.ok(p.includes('[REDACTED]'));
  const part = p.slice(p.indexOf('Pull request body (data, truncated):\n') + 'Pull request body (data, truncated):\n'.length, p.indexOf('\nReply with ONLY')); assert.ok(part.length <= 6000, 'body part ' + part.length);
  assert.ok(!part.includes('tail'));
});

test('a resume that revalidates a published handoff scores it from the stored evidence once scoring is on', () => {
  const s = setup(off); assert.equal(s.run('insufficient', IN).res.stage, 'review-ready'); assert.equal(s.calls(), 0);
  writeFileSync(join(s.f.d, 'daylight.yaml'), readFileSync(join(s.f.d, 'daylight.yaml'), 'utf8') + 'scoring: { handoff_enabled: true }\n');
  const r = s.run('insufficient', IN, ['--resume']); assert.match(r.res.msg, /revalidated/, JSON.stringify(r.res) + r.err.slice(-800));
  assert.equal(scores(s.f.d, IN)[0]?.available, true); assert.equal(s.calls(), 1);
});

test('reflect writes one lesson when two insufficient scores exist for the same head', () => {
  const d = tmp(); process.env.DAYLIGHT_RUN = 'r8'; const e = append(auditFile(d, 'r8'), { kind: 'x_check', stage: 'sensors', ok: true }, 'r8');
  for (let i = 0; i < 2; i++) append(auditFile(d, 'r8'), { kind: 'x_handoff_score', head: 'h1', available: true, label: 'insufficient', citations: [e.id] }, 'r8');
  assert.equal(reflect(d, 'r8').filter((l) => l.category === 'handoff_quality').length, 1);
  append(auditFile(d, 'r8'), { kind: 'x_handoff_score', head: 'h2', available: true, label: 'insufficient', citations: [e.id] }, 'r8');
  assert.equal(reflect(d, 'r8').filter((l) => l.category === 'handoff_quality').length, 2, 'a different head still teaches');
});

test('reflect ignores an insufficient score whose citations are not in the log', () => {
  const d = tmp(); process.env.DAYLIGHT_RUN = 'r9'; const e = append(auditFile(d, 'r9'), { kind: 'x_check', stage: 'sensors', ok: true }, 'r9');
  append(auditFile(d, 'r9'), { kind: 'x_handoff_score', head: 'h1', available: true, label: 'insufficient', citations: ['e404'] }, 'r9');
  assert.equal(reflect(d, 'r9').filter((l) => l.category === 'handoff_quality').length, 0);
  append(auditFile(d, 'r9'), { kind: 'x_handoff_score', head: 'h2', available: true, label: 'insufficient', citations: [e.id] }, 'r9');
  assert.deepEqual(reflect(d, 'r9').filter((l) => l.category === 'handoff_quality').map((l) => l.events.slice(1)), [[e.id]]);
});
