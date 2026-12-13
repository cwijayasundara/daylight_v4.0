# Cloud runtime (runtime: cloud) + Cloud Run wrapper — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Let one Daylight codebase run in a throwaway cloud machine (Claude Code cloud session or GitHub Actions) and finish with a merged PR deployed to GCP Cloud Run, while `runtime: local` behaves exactly as today.

**Architecture:** Three swappable pieces chosen by `runtime`: a GitHub transport (`gh` CLI vs REST via `gh api`), a run-state store (disk vs disk + private companion repo), and the end of the run (local compose deploy vs merge then wait for the deploy workflow). A separate wrapper repo (`daylight_v3.0`) holds the cloud setup script, GCP keyless setup, the Cloud Run workflow template, the bootstrap and the routine prompt.

**Tech Stack:** Node 24 TypeScript (type stripping), `node --test`, ajv, git plumbing, `gh api` (GitHub REST), bash, GitHub Actions, `google-github-actions/auth` + `deploy-cloudrun`.

**Spec:** `docs/superpowers/specs/2026-12-13-cloud-runtime-design.md`

## Global Constraints

- `runtime` default is `"local"`; with `local` every existing test passes **unmodified** (no test file outside new ones may change except to add cases).
- No factory code runs `gcloud`, `docker push` or any deploy command; `guard.ts` is not changed.
- No GCP key is created or stored anywhere; deploy auth is Workload Identity Federation restricted to the app repo and `refs/heads/main`.
- Run state never goes to the public app repo: only to `state.remote` (default `https://github.com/<owner>/<repo>-daylight-state.git`).
- Cloud runtime: `deploy.target` must be `remote`, `deploy.mode` must be `service`, `DAYLIGHT_RUN` must be set explicitly, compose file must define exactly one service.
- `deploy.remote` defaults: `workflow: "deploy-cloudrun.yml"`, `timeout_s: 1200`, `url_output: "log-line"`. URL line format: `DAYLIGHT_URL=<url>`.
- App conventions in cloud: service listens on `$PORT` (default 8080); smoke script targets `$BASE_URL`; both names appear in `.env_template`.
- REST merge: `PUT /repos/{o}/{r}/pulls/{n}/merge` with `merge_method: "squash"` and `sha: <head>`; never delete the branch.
- `DAYLIGHT_GH` remains the stub hook for both transports.
- Tests: `cd plugin && node --test tests/<file>.test.ts` for single files; `npm run typecheck`. (Full `npm test` is run by the human, per repo convention.)

## Review Focus

1. **A branch with an old closed PR and a new open one** — `findPr` must return the open PR, not the first list item. Test in Task 3.
2. **State repo missing or not writable** — the run must continue, audit `x_state_push` `ok:false`, retry at the next save, and never report `stage: "done"` without one successful push. Test in Tasks 4 and 6.
3. **Deploy workflow never starts for the merge commit** (missing file, path filter, Actions disabled) — the wait must stop within `ci.appear_s` with a message naming `deploy.remote.workflow`, not hang to `timeout_s`. Test in Task 6.
4. **Fresh VM resume where the run branch exists only on origin** — restore must fetch `daylight/run-<run>` before `runPipelineLocked`'s branch checks. Test in Task 5.
5. **REST merge refused (405 not mergeable / 409 head moved)** — returned as `{ error }` with GitHub's message; pipeline stops at `merge`, nothing deploys. Test in Task 3.

---

## Part A — factory (this repo, `plugin/`)

### Task 1: Config keys and cloud preflight

**Files:**
- Modify: `plugin/config/daylight.schema.json` (top-level `runtime`, `state`, `github`; `deploy.target` enum + `deploy.remote`)
- Modify: `plugin/config/defaults.json`
- Modify: `plugin/src/preflight.ts`
- Modify: `plugin/src/doctor.ts`
- Test: `plugin/tests/cloudconfig.test.ts` (new)

**Interfaces:**
- Produces: config fields `cfg.runtime: 'local'|'cloud'`, `cfg.deploy.target: 'local'|'test'|'remote'`, `cfg.deploy.remote: { workflow: string; timeout_s: number; url_output: 'log-line' }`, `cfg.state: { remote?: string }`, `cfg.github: { repo?: string }` (`owner/name`).
- Produces: `export function cloudPreflight(cwd: string, cfg: any, env?: NodeJS.ProcessEnv): string[]` in `preflight.ts`, called from `preflight()` when `cfg.runtime === 'cloud'`.

- [ ] **Step 1: Write failing tests**

```ts
test('runtime defaults to local and validates', () => {
  assert.equal(resolveConfigFromYaml(MIN_YAML).runtime, 'local');        // helper: write daylight.yaml in tmp, resolveConfig
  assert.deepEqual(validate({ ...MIN, runtime: 'cloud', deploy: { target: 'remote' } }), []);
  assert.ok(validate({ ...MIN, runtime: 'moon' }).length);
  assert.equal(resolveConfigFromYaml(MIN_YAML).deploy.remote.workflow, 'deploy-cloudrun.yml');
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
});
```

- [ ] **Step 2: Run** `node --test tests/cloudconfig.test.ts` — expect FAIL (`cloudPreflight` not exported / schema rejects `runtime`).
- [ ] **Step 3: Implement** schema + defaults (`"runtime": "local"`, `deploy.remote` defaults from Global Constraints). `cloudPreflight`: checks the four rules above; counts services with `yaml.parse(compose).services` keys (a missing compose file is not an error here — the delivery task creates it). In `preflight()`, the existing docker check runs when `target` is `local` **or** `remote`; append `cloudPreflight` errors when `runtime === 'cloud'`. `doctor`: warn line `CLAUDE_CODE_REMOTE is set but runtime is local` when `process.env.CLAUDE_CODE_REMOTE` and `cfg.runtime !== 'cloud'`.
- [ ] **Step 4: Run** the new test plus `tests/preflight.test.ts tests/validation.test.ts` — expect PASS.
- [ ] **Step 5: Commit** `feat: runtime/deploy.remote/state config and cloud preflight`.

### Task 2: GitHub transport interface + local implementation (pure refactor)

**Files:**
- Create: `plugin/src/github.ts`
- Modify: `plugin/src/pr.ts:54-108`, `plugin/src/ci.ts:14,30,53,133`, `plugin/src/workitem.ts:17`, `plugin/src/dream.ts:57`
- Test: `plugin/tests/github.test.ts` (new); existing `ci.test.ts`, `pr-decision.test.ts`, `cipipeline.test.ts`, `handoff.test.ts` must pass unchanged.

**Interfaces:**
- Produces (in `github.ts`):

```ts
export type R<T> = { ok: true; value: T } | { ok: false; error: string };
export interface PrInfo { number: number; state: 'OPEN' | 'CLOSED' | 'MERGED'; url: string; headSha: string }
export interface RunInfo { id: string; name: string; status: string; conclusion: string | null; url: string; path?: string; headBranch?: string }
export interface GitHub {
  findPr(branch: string): R<PrInfo | undefined>;
  createPr(o: { base: string; head: string; title: string; bodyFile: string }): R<{ url: string }>;
  editPrBody(branch: string, bodyFile: string): R<void>;
  mergePr(branch: string, head: string): R<void>;                     // squash, pinned to head
  checkRollup(branch: string): R<{ headSha: string; rollup: any[] }>;  // rollup in GraphQL statusCheckRollup shape
  runsForCommit(sha: string): R<RunInfo[]>;
  failedLog(runId: string): R<string>;                                 // raw text; caller trims (LOG_LINES/LOG_CHARS stay in ci.ts)
  issue(url: string): R<{ title: string; body: string; number: number; url: string }>;
}
export function github(cwd: string, runtime?: 'local' | 'cloud'): GitHub; // runtime omitted => resolveConfig(cwd).runtime ?? 'local'
export function cliGitHub(cwd: string): GitHub;   // today's gh calls, byte-identical args
```
- Local `mergePr` keeps `--delete-branch` (unchanged behaviour). `ci.ts` keeps exporting `gh` for `doctor.ts`.

- [ ] **Step 1: Write failing test** `github.test.ts`: with the bash stub pattern from `ci.test.ts` (`withGh`), assert `cliGitHub(d).findPr('b')`, `createPr`, `editPrBody`, `mergePr('b','abc')`, `runsForCommit('abc')`, `failedLog('7')`, `issue(url)` invoke exactly the argument lists in use today (e.g. `pr merge b --squash --delete-branch --match-head-commit abc`), and that a non-zero exit returns `{ ok:false, error }` containing stderr.
- [ ] **Step 2: Run** — FAIL (module missing).
- [ ] **Step 3: Implement** `cliGitHub`, `github()`; rewrite the call sites listed above to use `github(cwd)`. Error strings returned to callers keep today's prefixes (`gh pr create failed: `, `gh pr edit failed: `, `gh pr merge failed: `, `could not read the checks: `, `could not read the workflow runs: `, `gh issue view failed: `) so existing assertions hold.
- [ ] **Step 4: Run** `node --test tests/github.test.ts tests/ci.test.ts tests/pr-decision.test.ts tests/cipipeline.test.ts tests/handoff.test.ts tests/approve.test.ts` and `npm run typecheck` — PASS.
- [ ] **Step 5: Commit** `refactor: one GitHub transport for every gh call`.

### Task 3: REST implementation (`restGitHub`)

**Files:**
- Modify: `plugin/src/github.ts`
- Test: `plugin/tests/github-rest.test.ts` (new)

**Interfaces:**
- Consumes: `GitHub`, `R` (Task 2); `cfg.github.repo` (Task 1).
- Produces: `export function restGitHub(cwd: string, repo?: string): GitHub`; `export function repoSlug(cwd: string, configured?: string): string | undefined` (configured value wins; else parse `origin` with the same regex as `pipeline.ts:~106`, moved here and reused there). `github(cwd,'cloud')` returns `restGitHub`.

Endpoint mapping (all via `gh api`, `-H 'Accept: application/vnd.github+json'`):

| method | call |
|---|---|
| findPr | `GET repos/{slug}/pulls?head={owner}:{branch}&state=all&per_page=100`; pick the OPEN one, else the most recently updated; `merged_at` ⇒ `MERGED` |
| createPr | `POST repos/{slug}/pulls` fields `title, head, base, body` (body read from file, passed with `-F body=@file`) |
| editPrBody | findPr then `PATCH repos/{slug}/pulls/{n}` `-F body=@file` |
| mergePr | findPr then `PUT repos/{slug}/pulls/{n}/merge` `-f merge_method=squash -f sha={head}` |
| checkRollup | findPr (headSha) + `GET commits/{sha}/check-runs?per_page=100` mapped to `{__typename:'CheckRun', name, status: upper(status), conclusion: upper(conclusion)|null, detailsUrl: html_url}` + `GET commits/{sha}/status` statuses mapped to `{__typename:'StatusContext', context, state: upper(state), targetUrl}` |
| runsForCommit | `GET repos/{slug}/actions/runs?head_sha={sha}&per_page=100` → `{id, name, status, conclusion, url: html_url, path, headBranch: head_branch}` |
| failedLog | `GET actions/runs/{id}/jobs`, then for each job with conclusion `failure`: `GET actions/jobs/{jobId}/logs`, concatenated |
| issue | `GET repos/{o}/{r}/issues/{n}` parsed from the URL |

- [ ] **Step 1: Write failing tests** with a bash stub `gh` that switches on the `api` path and prints canned JSON; assert:
  - `findPr` with `[closedOld, openNew]` returns `openNew` (Review Focus 1); empty list ⇒ `value: undefined`.
  - `mergePr` sends `merge_method=squash` and `sha=abc`, never a `DELETE …/git/refs`; stub returning exit 1 with `{"message":"Pull Request is not mergeable"}` ⇒ `{ok:false}` whose error includes `not mergeable` (Review Focus 5).
  - `checkRollup` output fed to `summarize()` from `ci.ts` gives `green` for all-success, `pending` for an `in_progress` run, `red` for a failure status context.
  - `repoSlug` prefers configured `github.repo`; parses `https://github.com/o/r.git` and `git@github.com:o/r.git`; returns `undefined` for a non-GitHub URL.
- [ ] **Step 2: Run** — FAIL.
- [ ] **Step 3: Implement** `restGitHub`, `repoSlug`; replace the inline regex in `pipeline.ts` with `repoSlug`. A missing slug ⇒ every method returns `{ok:false, error:'no GitHub repository: set github.repo in daylight.yaml'}`.
- [ ] **Step 4: Run** new test + `tests/pipeline.test.ts` + typecheck — PASS.
- [ ] **Step 5: Commit** `feat: REST GitHub transport for cloud runtime`.

### Task 4: Run-state store

**Files:**
- Create: `plugin/src/statestore.ts`
- Test: `plugin/tests/statestore.test.ts` (new)

**Interfaces:**
- Produces:

```ts
export const STATE_PATHS = ['run-state.json', 'state.json', 'plan.json', 'inputs', 'escalations', 'stop', 'gate-request.md',
  'audit', 'trace.json', 'reviews', 'pr-body.md', 'handoff.json', 'reports']; // relative to .daylight/
export function stateRemote(cwd: string, cfg: any): string | undefined;  // cfg.state.remote ?? https://github.com/<slug>-daylight-state.git
export function saveState(cwd: string, cfg: any, run: string): { ok: boolean; detail: string };   // no-op ok:true when runtime !== 'cloud'
export function restoreState(cwd: string, cfg: any, run: string): { ok: boolean; restored: boolean; detail: string };
```

Behaviour: `saveState` builds a tree of the existing `STATE_PATHS` under `.daylight/` using a temporary `GIT_INDEX_FILE` (`git update-index --add --cacheinfo` from `git hash-object -w`), `write-tree`, `commit-tree` with parent `refs/daylight-state/<run>` if it exists, `update-ref` it, then `git push <remote> refs/daylight-state/<run>:refs/heads/run/<run>`. Before committing, run the same secret patterns the `secrets` sensor uses (`sensors.ts:102`; export that matcher as `secretHits(files: string[]): string[]`) over the files; any hit ⇒ `{ok:false, detail:'secret-like content in <file>; state not pushed'}` and nothing is pushed. Always appends audit `{kind:'x_state_push', phase:'state', ok, detail}`. `restoreState` fetches `run/<run>` from the remote into `refs/daylight-state/<run>` and checks the tree out into `.daylight/` (`git --work-tree=.daylight checkout <ref> -- .` via temp index); `restored:false` when the remote branch does not exist.

- [ ] **Step 1: Write failing tests** using a local bare repo as `state.remote`:
  - local runtime ⇒ `saveState` returns ok and pushes nothing.
  - cloud: write files for every `STATE_PATHS` entry plus `.daylight/run.lock` and `.daylight/sensors/x`; `saveState` ⇒ bare repo has branch `run/r1` containing the state files and **not** `run.lock`/`sensors`; working tree and `HEAD` unchanged; a second save creates a child commit.
  - a file containing `AKIA` + 16 uppercase chars ⇒ `ok:false`, remote unchanged.
  - remote path that does not exist ⇒ `ok:false`, audit event `x_state_push ok:false`, no throw (Review Focus 2).
  - `restoreState` into a fresh clone with no `.daylight/` ⇒ files equal the saved ones; unknown run ⇒ `restored:false`.
- [ ] **Step 2: Run** — FAIL.
- [ ] **Step 3: Implement** as above; export `secretHits` from `sensors.ts` and use it in the sensor too (no behaviour change).
- [ ] **Step 4: Run** new test + `tests/sensors*.test.ts` (whatever files cover secrets) + typecheck — PASS.
- [ ] **Step 5: Commit** `feat: run-state store pushes .daylight to a private state repo`.

### Task 5: Wire the store into the pipeline (save points, run-branch push, fresh-VM resume)

**Files:**
- Modify: `plugin/src/pipeline.ts` (`runPipelineLocked`: before the `oldRs` read ~line 80; `save()` ~line 133; `stopHuman` ~line 154; final results)
- Modify: `plugin/src/loop.ts` (after `x_task_end` passed, ~lines 101/143) — via a callback, not an import of statestore
- Test: `plugin/tests/cloudresume.test.ts` (new)

**Interfaces:**
- Consumes: `saveState`, `restoreState` (Task 4).
- Produces: `RunOpts.onTaskDone?: () => void` passed into the inner loop; `pipeline.ts` internal `persist()` = `save()` + (cloud only) `git push -q origin <branch>` if the branch exists + `saveState`.

- [ ] **Step 1: Write failing tests** (stubbed claude/gh as in `pipeline.test.ts`; origin and state remote are local bare repos; `runtime: cloud`):
  - after a run stopped with `--stop-after plan`, state repo has `run/<run>` with `run-state.json` whose `phases.plan === true`.
  - fresh clone of origin with no `.daylight/` and no local run branch, `--resume` with the same `DAYLIGHT_RUN` ⇒ restores state, fetches `daylight/run-<run>` from origin, continues (does **not** fail with `no run "<run>" to resume` or `run branch is missing`) (Review Focus 4).
  - runtime local ⇒ no push to origin before PR, no state repo writes (existing behaviour).
- [ ] **Step 2: Run** — FAIL.
- [ ] **Step 3: Implement:** at the top of `runPipelineLocked`, when `cfg.runtime === 'cloud' && o.resume && !existsSync(rsFile)`: `restoreState`, then `git fetch origin daylight/run-<run>:daylight/run-<run>` (ignore a missing remote branch). Replace the checkpoint calls with `persist()` at: every `save()` after the first, inside `stopHuman`, before each final `return` of a `Result`, and in `onTaskDone`.
- [ ] **Step 4: Run** new test + `tests/pipeline.test.ts tests/handoff.test.ts tests/cipipeline.test.ts` — PASS.
- [ ] **Step 5: Commit** `feat: cloud runs persist state and resume on a fresh machine`.

### Task 6: Cloud end of run — merge, then wait for the deploy workflow (pipeline + approve)

**Files:**
- Create: `plugin/src/remotedeploy.ts`
- Modify: `plugin/src/pipeline.ts:476-484` (after merge), `plugin/src/approve.ts:64-79` (deploy step), `plugin/src/delivery.ts:12` (`target` `remote` runs the compose check like `local`)
- Modify: `plugin/src/cli.ts` (`deploy` command: `--remote` path)
- Test: `plugin/tests/remotedeploy.test.ts` (new), `plugin/tests/approve.test.ts` (add cases)

**Interfaces:**
- Consumes: `github(cwd).runsForCommit`, `failedLog` (Tasks 2–3); `cfg.deploy.remote`, `cfg.ci.appear_s`, `pollSeconds(cfg)`.
- Produces: `export async function waitForDeploy(cwd: string, cfg: any, mergeSha: string): Promise<{ ok: boolean; url?: string; msg: string; log?: string }>`.

Rules: a run counts when `path` ends with `/${deploy.remote.workflow}`. None within `ci.appear_s` ⇒ `{ok:false, msg:'deploy workflow <name> did not start for <sha7> within <n>s'}` (Review Focus 3). Completed success ⇒ fetch job logs (reuse the `failedLog` endpoint pair for all jobs, or a `jobLog` helper) and extract the last `DAYLIGHT_URL=(\S+)`; missing line ⇒ `ok:false`, `msg` says the workflow printed no `DAYLIGHT_URL=`. Failure ⇒ `ok:false` with trimmed failed log. Not finished by `timeout_s` ⇒ `ok:false` timeout.

- [ ] **Step 1: Write failing tests** for `waitForDeploy` (stub `gh`): success with URL; success without URL line; failure; no run within `appear_s: 0`; another workflow's run for the same sha ignored. Pipeline test (`runtime: cloud`, gates 0, stubbed): after merge, `x_deploy_result` has `ok:true, url`, `stage === 'done'`, and `docker compose up -d` for deploy was **not** called (only the pre-merge delivery check). Red deploy ⇒ `stage: 'deploy'`, `gate-request.md` exists and contains the failed log tail. State push failing on every save ⇒ result is not `done` (Review Focus 2). Approve test: `runtime: cloud` `approve pr` uses REST merge then `waitForDeploy`; with no `.daylight/run-state.json` ⇒ error `no restored state: resume the run in a cloud session first`.
- [ ] **Step 2: Run** — FAIL.
- [ ] **Step 3: Implement** `remotedeploy.ts`; in `pipeline.ts` choose `deploy` vs `waitForDeploy` by `cfg.deploy.target === 'remote'` (merge sha = `git rev-parse origin/<base>` after the existing `pull --ff-only`); red/timeout ⇒ `stopHuman('deploy', msg, 'escalation', ['.daylight/audit/<run>.jsonl'])`. Same switch in `approve.ts`; add the restored-state refusal. `delivery.ts`: `if (d.target !== 'local' && d.target !== 'remote')`.
- [ ] **Step 4: Run** new tests + `tests/approve.test.ts tests/acmodes.test.ts tests/pipeline.test.ts` — PASS.
- [ ] **Step 5: Commit** `feat: cloud runs end with merge and the Cloud Run deploy workflow`.

### Task 7: `init` flags, app conventions, spike extension

**Files:**
- Modify: `plugin/src/init.ts:59-101`, `plugin/src/cli.ts:227-230`
- Modify: `plugin/src/docs.ts` (cloud: `.env_template` must list `PORT` and `BASE_URL`)
- Modify: `plugin/rules/guides.md` (cloud app conventions paragraph), `plugin/skills/design/SKILL.md` (single service, `$PORT`, smoke via `$BASE_URL`, when `runtime: cloud`)
- Modify: `spikes/cloud-nested-claude/probe.sh` (print `git remote get-url origin` and `gh api user --jq .login` exit code), its README table
- Modify: `README.md`, `plugin/commands/ship.md` (flags)
- Test: `plugin/tests/init.test.ts` or the existing init test file (add cases), `plugin/tests/docs*.test.ts` (add cases)

**Interfaces:**
- Produces: `initRepo(cwd, cfg, o: { stack?; gates?; github?; visibility?: 'public'|'private'; runtime?: 'local'|'cloud' })`; CLI flags `--visibility`, `--runtime`.

- [ ] **Step 1: Write failing tests:** `--github --visibility public` calls `gh repo create <name> --public --source=. --remote=origin`; default still `--private`; `--runtime cloud` writes `runtime: cloud` and `deploy: { target: remote, smoke_command: … }` to `daylight.yaml`; docs sensor in cloud fails when `.env_template` lacks `BASE_URL`, passes with `PORT=` and `BASE_URL=`; local runtime unaffected.
- [ ] **Step 2: Run** — FAIL.
- [ ] **Step 3: Implement**; guidance text (verbatim for guides.md): "When daylight.yaml sets runtime: cloud, the app is one container built from the root Dockerfile, listens on $PORT (default 8080), and the smoke script reads its target from $BASE_URL. docker-compose.yml has exactly one service and is only used for the pre-merge check."
- [ ] **Step 4: Run** the touched test files + typecheck; run `sh spikes/cloud-nested-claude/probe.sh` locally — all four checks still PASS and the remote URL line prints.
- [ ] **Step 5: Commit** `feat: init --visibility/--runtime and cloud app conventions`.

---

## Part B — wrapper repo `/Users/cwijayasundaragmail.com/Documents/learning_101/daylight_v3.0`

Starts after Task 7 (it calls the new init flags). `git init` the folder; branch `main`. Scripts are bash with `set -euo pipefail`; tests are `bats`-free shell tests under `tests/` that stub `gh`, `gcloud`, `git` via `PATH`.

### Task 8: Cloud environment setup + routine prompt

**Files:** `env/setup.sh`, `env/DAYLIGHT_REF` (pinned SHA of this repo's merged commit), `routine/prompt.md`, `tests/setup.test.sh`

- [ ] **Step 1: Failing test:** with stub `curl`/`git`/`npm`/`docker` on `PATH`, `env/setup.sh` clones `https://github.com/cwijayasundara/daylight-factory.git` into `$HOME/daylight` at the SHA in `env/DAYLIGHT_REF`, runs `npm ci` in `plugin/`, installs Node 24 into `$HOME/.node24` and prepends it to `PATH` via `~/.bashrc`, exits non-zero with `docker is not available` when the `docker info` stub fails.
- [ ] **Step 2–4:** implement, run `bash tests/setup.test.sh` — PASS.
- [ ] **Step 5:** `routine/prompt.md` text: treat the payload as the PRD path (default `prd.md`) or a `resume <run>` command; set `DAYLIGHT_RUN` to the payload run id or `cloud-$CLAUDE_CODE_REMOTE_SESSION_ID`; run `node $HOME/daylight/plugin/src/cli.ts run <prd> --agents --summary-out .daylight/summary.json` in the background and wait on it (resume form adds `--resume`); on an inner-loop escalation, resume up to 3 times (the `/daylight:goal` rule); report the final JSON; never push to `main`. Commit `feat: cloud environment setup and routine prompt`.

### Task 9: GCP keyless setup + Cloud Run deploy workflow template

**Files:** `gcp/setup.sh`, `templates/deploy-cloudrun.yml`, `tests/gcp.test.sh`, `tests/template.test.sh`

- [ ] **Step 1: Failing tests:** `gcp/setup.sh --project P --region R --repo owner/app` with stub `gcloud`/`gh` records: enable `run.googleapis.com artifactregistry.googleapis.com iam.googleapis.com iamcredentials.googleapis.com`; create AR repo `daylight` (skip if exists); SA `daylight-deploy@P.iam.gserviceaccount.com` with roles `roles/run.admin`, `roles/artifactregistry.writer`, `roles/iam.serviceAccountUser`; WIF pool `github` + provider `github` with `attribute-condition` `assertion.repository=='owner/app' && assertion.ref=='refs/heads/main'`; `gh variable set` for `GCP_PROJECT GCP_REGION GCP_WIF_PROVIDER GCP_DEPLOY_SA GCP_AR_REPO`. Never calls `gcloud iam service-accounts keys create`. Re-running makes no create calls for existing resources. Template test: YAML parses; triggers only `push: branches: [main]` and `workflow_dispatch`; `permissions: id-token: write, contents: read`; has steps `auth`, `build & push`, `deploy-cloudrun` with `flags: --allow-unauthenticated` and `env_vars` none, a smoke step with `BASE_URL: ${{ steps.deploy.outputs.url }}`, and a final step echoing `DAYLIGHT_URL=${{ steps.deploy.outputs.url }}`; every `uses:` pinned to a 40-char SHA.
- [ ] **Step 2–4:** implement; the template's smoke step reads `smoke_command` from `daylight.yaml` with `python3 -c` and a regex over the single `smoke_command:` line (no `yq` dependency). Run both tests — PASS.
- [ ] **Step 5: Commit** `feat: GCP keyless setup and Cloud Run deploy workflow`.

### Task 10: Bootstrap + README

**Files:** `bootstrap/new-app.sh`, `README.md`, `tests/bootstrap.test.sh`

- [ ] **Step 1: Failing test** with stubs: `bootstrap/new-app.sh my-app --stack python --project P --region R` in an empty temp dir runs, in order: `gh repo create my-app --public --clone`; `node $DAYLIGHT/plugin/src/cli.ts init --stack python --gates 0 --runtime cloud`; copies `templates/deploy-cloudrun.yml` to `.github/workflows/`; `gcp/setup.sh --project P --region R --repo <owner>/my-app`; `gh repo create my-app-daylight-state --private`; commit `initial baseline` and `git push -u origin main`; `gh api -X PUT repos/<owner>/my-app/branches/main/protection` with `required_status_checks.contexts` from `daylight-ci.yml` job names and `required_pull_request_reviews: null`, `enforce_admins: false`. Refuses when the target dir is not empty.
- [ ] **Step 2–4:** implement; run test — PASS.
- [ ] **Step 5:** README: the five-step end-to-end flow from the spec; commit `feat: bootstrap a public app repo wired for Cloud Run`.

### Task 11: Live verification (human-assisted)

Not automated. Follow the spec's order of work step 7 and the report's test ladder, on a throwaway public repo and a throwaway GCP project. Record results in `daylight_v3.0/docs/verification.md`: spike output (including remote URL format), a tiny PRD run end-to-end, the Cloud Run URL, the state repo branch, one forced resume on a new session.

---

## Execution notes

- Part A tasks are sequential (each consumes the previous Interfaces). Part B tasks 8–10 are independent of each other.
- Task 0 from the spec (run the spike in a cloud session) is the user's and gates Task 11 only; Part A/B code is host-agnostic.
