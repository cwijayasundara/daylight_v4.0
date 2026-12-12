# Open Factory Spec Improvements Implementation Plan

> **For agentic workers:** Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox syntax for tracking.

**Goal** Make Daylight's experiment results trustworthy, deliver review-ready PRs for a brownfield pilot, and use measured evidence to improve the factory.

**Architecture** Keep the existing replay CLI and TypeScript pipeline. Add a persisted handoff mode to the pipeline, then use that outcome for paired benchmark trials and sampled advisory scoring.

**Tech stack** TypeScript, Node.js 24+, Git, existing GitHub and Claude adapters, YAML, and Node's built-in test runner.

**Spec** [Open Factory Spec improvements for Daylight](../specs/2026-12-12-open-factory-improvements-design.md)

## Status

- Implemented in the working tree and verified with stubs (`cd plugin && npm test` and `npm run typecheck` pass, 547 tests; ledger 3911 of 4000). Nothing is committed yet, so every "commit by path" step is pending.
- Task 2b was mostly pulled into Task 2a: the mode, resume inheritance, withdrawal and the `x_check` success event landed with the handoff itself, so the 2b tests live in `handoff.test.ts` next to the 2a ones.
- Built beyond the plan: `handoff_scorer` role, model and budget keys and `scoring.timeout_s` (default 300); the scorer has no tools; `reflect` runs after every review-ready handoff (also repeats on resume), after the score; an unavailable score is reused on resume; a skipped or neutral required check stops as `missing`; the suite's `successDescription` is `{text, acceptanceChecks, requiredChecks}`; `configCommit` records the one-commit config child; `belowLivePilotMinimum` flags live runs under 3 repetitions; trial directories are `<suite>~<case>~<variant>~<n>` with escaped parts.
- Pending, live: choose and create the disposable pilot repository, seed the three cases (the `daylight-pilot-app` kit has them), run the live comparison with at least 3 repetitions, and record results with trial counts and variant identities.

## Global constraints

- Use TypeScript on Node.js 24+ and the repository's existing dependencies.
- Preserve the existing delivery workflow as the default. The review-ready workflow is opt-in.
- Preserve existing verification and approval policy. Scorer output is advisory.
- Run standard verification with local fixtures and stubbed agents and GitHub. Record live measurements separately.
- Stay within the ledger: every new `plugin/src` file starts with a `Reuses:` header in its first five lines, and `node plugin/src/cli.ts ledger --check` passes (baseline 3524 of 4000 custom lines; 3911 after Tasks 1 to 4). Run it at the end of Tasks 2a, 2b, 3 and 4.

## Review focus

- A zero-exit inner process can omit a task, or emit invalid JSON. Replay must fail the case.
- A failed attempt followed by a passing retry must be judged on that task's final verdict.
- A previous successful handoff can become stale after a manual commit. A failed resume must withdraw it.
- A named required check can be missing while unrelated checks are green. The pilot must stop.
- A result can be unpriced or missing entirely. The trial stays in the benchmark denominator and incomplete spend stays visible.

Run commands from the repository root unless indicated. Each task can land separately after its focused tests pass.

## Task 1. Correct frozen-plan replay scoring

**Files** Modify `plugin/src/replay.ts`, `plugin/src/loop.ts`, `plugin/src/cli.ts` (replay branch exits nonzero when any case fails), and `plugin/tests/replay-offline.test.ts`.

**Interface** Keep `replay(casesDir: string, n: number, configs: string[]): string` and `pareto(rows: ReplayRow[]): ParetoPoint[]`. The replay CLI exits nonzero when any case fails. In the replay module, use `replayPassed(expectedIds: string[], innerStatus: number | null, innerOutput: string, events: DEvent[], sensorsOk: boolean): boolean` for the per-case decision.

- [x] Copy the existing `bh11` fixture in a test and give its last task a dependency of `missing-task`. Initialize each case copy as a git repository. Assert replay renders `0/1 (0%)` and exits nonzero even though the fixture's sensor command succeeds. Add decision tests asserting false for no tasks, invalid JSON, nonzero exit, missing/blocked/escalated status, missing final passing evidence, and failing sensors. Assert true when a task's failure is followed by its own passing retry and all other tasks pass.
- [x] Run `node --test plugin/tests/replay-offline.test.ts`. Verify the incomplete fixture currently reports `1/1 (100%)`.
- [x] Read planned IDs using `loadPlan`. Validate stdout as the inner command's task status object. Use the last `verdict` event for each expected task ID (evaluator or harness; it must equal pass, and inconclusive fails) and the sensor exit status. Set `DAYLIGHT_AUDIT_ROOT` to a fresh directory per case and configuration; `loop.ts` currently passes its cwd as audit root to generator and evaluator children while its own events follow `DAYLIGHT_AUDIT_ROOT`, splitting the log, so change it to pass that root to the children. Read each case's log from `<root>/.daylight/audit/<run>.jsonl` by explicit path. Render a failed case verdict for an invalid plan or child result and continue the matrix. Give each trial a fresh audit directory outside the copied fixture. Resolve config paths before spawning and give variants with colliding basenames distinct display names. Add assertions that two same-basename configs produce two rows in the aggregate and that ambient or copied audit output does not affect fresh cases.
- [x] Rerun the focused tests plus `plugin/tests/dream.test.ts`. Confirm the incomplete fixture fails replay, the original fixture passes, and the existing two-config Pareto report still works. Commit the replay fix and tests by path.

## Task 2a. Add review-ready mode, required checks, gate policy and the handoff file

**Files** Modify `plugin/src/cli.ts`, `plugin/src/pipeline.ts`, `plugin/src/approve.ts`, `plugin/src/ci.ts`, `plugin/src/gate.ts`, `plugin/src/pr.ts`, `plugin/commands/run.md`, `plugin/config/defaults.json`, `plugin/config/daylight.schema.json`, `plugin/tests/pipelinelib.ts`, and `README.md`. Add `plugin/tests/handoff.test.ts`.

**Interfaces** Add optional `handoff?: 'pr' | 'delivery'` to pipeline run options and state; absent means delivery. Add `ci.required_checks: string[]` with default `[]`. Publish `stage: 'review-ready'` with `.daylight/handoff.json` containing `run`, `prUrl`, `baseSha`, `headSha`, `requiredChecks: string[]`, and `evidence: Record<string, string[]>` keyed by `tests`, `trace`, `judge`, `codeReview`, `securityReview`, and `ci`. Evidence values are audit event IDs. Emit one `x_review_ready` event per verified head. `openPrUrl` in `pr.ts` already reads `state,url` and `readChecks` in `ci.ts` already requests `headRefOid,statusCheckRollup`; reuse them and add required-check name matching on top. A required check passes only on a success conclusion; skipped, neutral, pending, missing, or any non-success duplicate-named check fails it (deliberately stricter than `ci.ts`, which passes SKIPPED and NEUTRAL), and unrelated red checks are ignored. Pilot required checks must have no path filters.

- [x] Add a stubbed remote test asserting green CI returns code 0 and `stage: 'review-ready'`, the handoff's `headSha` equals both the run branch and the head in the successful CI event, and the stub log has no merge or post-merge deploy. Extend the GitHub stub with check conclusions and duplicate names. Add tests for a pending, skipped, neutral or absent required check despite green unrelated checks, a medium-tier run that passes with only the tier-driven human requirement excluded, a degraded-evaluator-only approval that still blocks, failed reviews, red then green, two red heads with one repair, `ci.max_rounds: 1` with no repair, and no remote.
- [x] Add PR decision tests. Assert `approve pr` and `approve pr --force` are refused, `gate decide pr` is refused in handoff, and `reject pr --force --feedback` only records the rejection and resumes into a fix round from an escalated gate, with neither command merging or deploying.
- [x] Run `node --test plugin/tests/handoff.test.ts` and confirm the new cases fail at the missing workflow branch.
- [x] Parse and persist the mode before starting paid work. Validate the pilot remote and the nonempty required-check list.
- [x] In the pilot branch, use existing local checks and Gate 2 evidence to resolve blocking local findings before submitting a head. Preserve design approvals and any agent review required by policy. Verify that the PR is open and that all named checks on its head succeeded on two consecutive green reads. Reuse the persisted distinct-head repair bookkeeping: stop at the second distinct red head (`redHeads.length >= min(ci.max_rounds, 2)`), so `max_rounds: 1` means no repair. Evaluate the PR gate with only the tier-driven human requirement excluded (degraded-only approval still blocks, `tiers.ts`). Refuse `approve pr` including with `--force`, allow `reject pr --feedback` as the only exit from an escalated or rejected gate, and update the `stopHuman` text in `pipeline.ts` to name it and drop the "approve pr (merges, deploys, reflects)" line in this mode. Leave required human merge approval to GitHub and route unresolved evidence or CI errors to the existing handoff notification. Publish the handoff atomically after evidence validation and document the flag, success meaning, evidence file, and expected CI configuration.
- [x] Run `node --test plugin/tests/{handoff,cipipeline,hardening,pipeline,config}.test.ts` and `node plugin/src/cli.ts ledger --check`. Headroom after Task 1 is about 448 lines (3552 of 4000); stop and trim if Task 2a exceeds its share. Commit by path.

## Task 2b. Resume revalidation, withdrawal and head-carrying checks

**Files** Modify `plugin/src/pipeline.ts` (including `x_check` in `checks()`), `plugin/src/cli.ts` if resume flags need it, `plugin/tests/handoff.test.ts` (mostly done within Task 2a), and `README.md`.

**Interfaces** Emit `x_handoff_withdrawn` when revalidation fails. `x_check` is already emitted on failure in `checks()` (`pipeline.ts`); also emit `x_check {stage, ok: true, head: candidate}` on success so test, trace, judge and sensor evidence carries its head.

- [x] Add resume tests. Assert the mode survives omitted flags, a conflicting explicit mode fails, and repeated success leaves one readiness event. Assert a manual commit followed by failed validation, a closed PR, or a named check that turns red at the same head leaves no current handoff and emits `x_handoff_withdrawn`. Assert a repeat resume with a matching handoff revalidates only PR state and checks. Assert a successful `checks()` emits `x_check` with `ok: true` and the candidate head. Preserve the existing default delivery test.
- [x] Run the new cases and confirm they fail first.
- [x] On resume keep the recorded mode, invalidate stale handoff evidence before checking a changed candidate, and keep using the same PR. Record successful test, trace, judge and sensor checks with the candidate SHA through the `x_check` success event. Use the review ranges and CI head already recorded in the audit log when collecting citations.
- [x] Run `node --test plugin/tests/{handoff,cipipeline,hardening,pipeline,config}.test.ts` and `node plugin/src/cli.ts ledger --check`. Verify both workflows, the CI cap, and the resume cases. Commit by path.

## Task 3. Run a commit-pinned benchmark matrix

**Files** Add `plugin/src/factory-benchmark.ts` (with a `Reuses:` header) and `plugin/tests/factory-benchmark.test.ts`. Modify `plugin/src/cli.ts`, `plugin/src/dream.ts`, `plugin/tests/dream.test.ts`, and `README.md`.

**Interfaces** Add `daylight benchmark run --suite <file> --out <directory>`. A YAML suite has `repo`, `cases` with `id`, `baseRef`, `baseSha`, `inputFile`, and a non-normative `successDescription` mapped to acceptance-check IDs or `ci.required_checks`, and two named `variants` with `name` and `configFile`. Resolve referenced files relative to the suite. Add optional `repetitions` (default 1). Run the current Daylight revision against both variants. Write `comparison.json` and `comparison.md`. Add optional `daylight dream run --benchmark-report <comparison.json>` to attach a validated summary to the proposed PR.

- [x] Test the matrix through an injected trial runner. Assert the same three cases and 40-character starting SHAs reach both variants. Assert a moved `baseRef` does not change the starting commit, each trial runs on a disposable branch `bench/<suite>/<case>/<variant>/<n>` at `baseSha`, and an unfetchable `baseSha` yields a launch-failure row. Assert scheduled trials equal cases x variants x repetitions, differing runner identity marks the report non-comparable, and a winner is declared only when review-ready counts differ by at least `ceil(repetitions * cases / 2)`, else winner is null with reason `insufficient sample`. Assert the trial base branch is pushed to origin before the run and deleted afterwards, and that two variants' run bases differ only by `daylight.yaml`. Assert failures stay in the denominator, a zero-success arm and an incompletely metered arm yield `costPerSuccess: null`, and an arm with one success and a total metered cost of 3 across success and failure reports `costPerSuccess: 3`. Add a dream test that captures the rendered PR body and checks the supplied comparison's baseline, candidate, sample sizes, and measured results.
- [x] Run `node --test plugin/tests/{factory-benchmark,dream}.test.ts` after adding the tests. Verify they fail on the missing command or report support.
- [x] Validate unique IDs and variant names, exact commit SHAs, suite-relative file inputs, and resolved configurations differing in one key, reporting the key and both values; pin `scoring.handoff_enabled: false` in both or report scorer spend separately. Use a fresh checkout and a unique `DAYLIGHT_RUN` per trial. Create `git checkout -B <trialBranch> <baseSha>`. The variant `--config` is not threaded to child commands (`pipeline.ts`, `approve.ts`), so the case `baseSha` stays the reported starting commit and the run base is a one-commit child that adds the variant `daylight.yaml`, recorded as `configCommit`. Push the trial branch to origin before the run and delete it afterwards. Require pilot workflows to trigger on pull requests to `bench/**` or have no branch filter, else the trial is a launch failure. Invoke `run <input> --base <trialBranch> --handoff pr --summary-out <file>`. Record the Daylight revision, config digest, effective model identifiers, and runner and toolchain identity. Derive success from the review-ready outcome and handoff evidence. Each scheduled trial yields a measured result or a launch failure. Document the requirement to encode the suite's `successDescription` criteria in its saved acceptance checks and required CI.
- [x] Generate the JSON comparison and Markdown report with denominators, latency for successful handoffs and failed-run elapsed time, total known spend, unpriced usage, cost per success, and human touchpoints. Validate the versioned report before attaching its summary to a dream PR. Accept existing dream invocations without a report.
- [x] Rerun the focused tests (commit by path is pending) and run `node plugin/src/cli.ts ledger --check`. The CI-only first-head failure design is in the pilot kit: local sensors pass and the required `test` check fails on the first candidate because `scripts/ci-check.ts` finds an undocumented command; preflight stays green and `.github/workflows` is untouched. Documented the requirement to encode `successDescription` in the saved acceptance checks and required CI. Verified the matrix with a stubbed run against a local origin (`daylight-pilot-app/pilot/dry-run.mjs`).
- [ ] Pending, live: select and create the disposable pilot repository, prepare the suite, run it with at least 3 repetitions, and record live results with trial counts and baseline and variant identities.

## Task 4. Score a sample of completed handoffs

**Files** Add `plugin/src/handoff-score.ts` (with a `Reuses:` header), `plugin/skills/handoff-rubric/SKILL.md`, and `plugin/tests/handoff-score.test.ts`. Modify `plugin/src/agent.ts`, `plugin/src/pipeline.ts`, `plugin/src/reflect.ts`, `plugin/config/defaults.json`, `plugin/config/daylight.schema.json`, and `README.md`.

**Interfaces** Add `scoring.handoff_enabled: boolean` with default `false`, `models.handoff_scorer` with default `claude-sonnet-5-5`, and `agents.max_budget_usd.handoff_scorer` with default `1`. A scorer answer contains `label: 'sufficient' | 'insufficient'` and `citations: string[]`. Record valid results and unavailable outcomes as `x_handoff_score` events keyed by run and head. Reflection consumes valid insufficient results as `category: 'handoff_quality'`.

- [x] Test the enabled and disabled paths, one deterministic sample bucket out of ten, and repeated resume. Assert an insufficient score with a valid citation yields one cited lesson. Assert an unknown citation, malformed output, nonzero exit, or budget stop yields unavailable with the original `review-ready` result and no handoff-quality lesson.
- [x] Run `node --test plugin/tests/{handoff-score,handoff,dream}.test.ts`. Confirm the new scoring expectations fail before implementation.
- [x] Add the rubric and a separately scoped scoring role to the shared agent launcher. Hash run IDs to choose a deterministic sample. After recording a successful handoff, score only the bounded, sanitized evidence for that head with audit event IDs. Validate citations before recording a label. Record scorer usage and errors. On resume reuse an existing result for the same head. Call `reflect` after a review-ready handoff, including on skipped and unsuccessful scoring paths. Confirm the cited lesson is saved once and document the opt-in.
- [x] Rerun the focused tests. From `plugin/`, run `npm run typecheck` and `npm test`, then `node plugin/src/cli.ts ledger --check` from the root. Commit the scorer, role configuration, tests, and documentation by path.
