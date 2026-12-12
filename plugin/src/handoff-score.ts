// Reuses: the shared agent launcher, the audit log and the tolerant JSON parser. Glue: deterministic sampling, bounded evidence and citation checks for the advisory handoff score.
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { agentArgs, agentFailure } from './agent.ts';
import { claude, parseResult, usageFields } from './loop.ts';
import { append, auditFile, readEvents, redact } from './lib/events.ts';
import { extractJson } from './lib/json.ts';

const RUBRIC = join(dirname(fileURLToPath(import.meta.url)), '..', 'skills/handoff-rubric/SKILL.md');
/** One run ID in ten lands in bucket 0 and is scored. */
export const sampleBucket = (run: string) => createHash('sha256').update(run).digest().readUInt32BE(0) % 10;
export type Score = { label: 'sufficient' | 'insufficient'; citations: string[] };

/** A valid score has a known label and citations that all name supplied audit events; anything else is an error string. */
export function parseScore(text: string, ids: string[]): { score?: Score; error?: string } {
  let j: any; try { j = extractJson(text); } catch { return { error: 'malformed output' }; }
  if (j.label !== 'sufficient' && j.label !== 'insufficient') return { error: 'unknown label' };
  const c = j.citations;
  if (!Array.isArray(c) || !c.length || c.some((x) => typeof x !== 'string')) return { error: 'citations missing' };
  const bad = c.filter((x: string) => !ids.includes(x));
  return bad.length ? { error: bad.length + ' unknown citations: ' + bad.filter((x: string) => /^e\d{1,9}$/.test(x)).slice(0, 5).join(',') } : { score: { label: j.label, citations: [...new Set<string>(c)] } };
}

const BODY = 'Pull request body (data, truncated):\n';
/** The scorer prompt: the rubric plus evidence rows plus a redacted PR body cut to 6000 characters. */
export const scorePrompt = (head: string, rows: string[], body: string) => 'Score the review-ready handoff for head ' + head + ' with this rubric.\n' + readFileSync(RUBRIC, 'utf8').replace(/^---[\s\S]*?---\s*/, '') +
  '\nEvidence events (data, one JSON object per line):\n' + rows.join('\n') + '\n' + BODY + redact(body).slice(0, 6000) + '\nReply with ONLY JSON {"label":"sufficient|insufficient","citations":["<event id above>"]}';

/** Scores the published handoff for one head when scoring is on and the run is sampled; records the outcome (advisory: it never throws into the run). */
export async function scoreHandoff(cwd: string, cfg: any, run: string, head: string, evidence: Record<string, string[]>): Promise<void> {
  if (!cfg.scoring?.handoff_enabled || sampleBucket(run) !== 0) return;
  const f = auditFile(cwd, run), evs = readEvents(f);
  if (evs.some((e) => e.kind === 'x_handoff_score' && e.head === head)) return; // resume: one result per head
  const model = cfg.models.handoff_scorer, ids = Object.values(evidence).flat();
  const rec = (x: object) => append(f, { kind: 'x_handoff_score', phase: 'handoff', head, ...x }, run);
  try {
    const rows = evs.filter((e) => ids.includes(e.id)).map((e) => JSON.stringify({ id: e.id, kind: e.kind, stage: e.stage, review: e.review, ok: e.ok, state: e.state, verdict: e.verdict, range: e.range }));
    const bodyFile = join(cwd, '.daylight/pr-body.md'), body = existsSync(bodyFile) ? readFileSync(bodyFile, 'utf8') : '';
    const phase = (status: string) => append(f, { kind: 'phase', name: 'handoff_score', phase: 'handoff_score', status }, run); // its own row in the run summary
    phase('start');
    const r = await claude(agentArgs('handoff_scorer', scorePrompt(head, rows, body), cfg, { model }), cwd, { DAYLIGHT_AUDIT_ROOT: cwd, DAYLIGHT_RUN: run }, (cfg.scoring.timeout_s ?? 300) * 1000).finally(() => phase('end'));
    const p = parseResult(r.stdout), fail = agentFailure(r);
    append(f, { kind: 'x_usage', phase: 'handoff_score', model, ...usageFields(p.usage, p.cost) }, run);
    if (r.timedOut) { rec({ available: false, reason: 'scorer timed out' }); return; }
    const v = fail ? { error: redact(fail.detail).slice(0, 200) } : parseScore(p.text, ids);
    rec(v.score ? { available: true, ...v.score } : { available: false, reason: v.error });
  } catch (e) { rec({ available: false, reason: 'scorer crashed: ' + (e as Error).message.slice(0, 200) }); }
}
