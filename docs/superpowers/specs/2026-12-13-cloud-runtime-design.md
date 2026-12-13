# Cloud runtime for Daylight (runtime: cloud) + Cloud Run wrapper — design

Date: 2026-12-13 · Status: draft for approval

## Intent

Run the Daylight factory with the laptop closed. From an idea prompt and a research prompt, the user wants Daylight to:

1. create a **public** GitHub repo for the app,
2. build the app requirement by requirement with the full factory (design, plan, TDD inner loop, sensors, judge, reviews, CI, Gate 2),
3. deploy it to **GCP Cloud Run**.

Why one codebase: the verification layer (nearly all of `plugin/src`) is identical locally and in the cloud. Only GitHub transport, run-state persistence and the end of the run differ. A fork would double every future fix.

## Goals

- A `runtime: local | cloud` setting in `daylight.yaml` (default `local`). With `cloud`, a run works where (a) GitHub GraphQL is unavailable, (b) the machine is thrown away after the run, (c) the real deploy happens on GitHub Actions, not on the machine.
- The cloud pieces work the same whether the factory runs in a Claude Code cloud session or in a GitHub Actions job (fallback if the nested-claude spike fails).
- `init` can create a public repo.
- A separate wrapper repo, `daylight_v3.0`, holds everything cloud- and GCP-specific: environment setup script, bootstrap for a new app repo, GCP keyless-auth setup, Cloud Run deploy workflow template, and the saved routine prompt.

## Non-goals (v1)

- A dispatcher service, queue, or dashboard (fire routines by hand or curl).
- Cloud Run **jobs** (`deploy.mode: job`); v1 supports `deploy.mode: service` only in cloud runtime and refuses `job` at preflight.
- Multiple environments (staging/prod), custom domains, databases or other GCP resources.
- Automatic fix rounds for a failed live deploy (v1 stops for a human).

## Anti-goals (would be a failure even if it works)

- Any GCP credential reachable by a factory model session or stored in the repo. Deploy auth is keyless (Workload Identity Federation) and lives only in the GitHub Actions deploy job.
- The factory itself running `gcloud`, `docker push` or any real deploy command. `guard.ts` stays unchanged.
- Any behaviour change for `runtime: local`. All existing tests pass unmodified.
- Secrets **or the build record** (audit log, unfixed security findings, reviews) published in the public app repo. Run state goes to a private companion repo (see Run-state store).

## Constraints (from the cloud-environment research, `reports/Cloud coding agent factory orchestration.md`)

- Cloud session GitHub proxy: GraphQL returns 403 (so `gh pr create/edit/merge/view --json`, `gh issue view`, `gh run list --json` are unusable), branch deletion is refused; REST via `gh api` is expected to work. Only repos attached to the session are reachable.
- Cloud VM: Ubuntu, ~4 vCPU / 16 GB, Docker present, Node 20–22 (Daylight needs 24). Foreground commands cap at 10 min; idle VMs can be reclaimed.
- Nested `claude -p` in a cloud session is unverified (`spikes/cloud-nested-claude/`). This must be run first; it decides the host (cloud session vs Actions), not the factory design.

## Approaches considered

- **A. Swappable pieces inside the factory, chosen by `runtime`** — three narrow interfaces with local and cloud implementations. Touches `pr.ts`, `ci.ts`, `workitem.ts`, `dream.ts`, `init.ts`, `pipeline.ts`, but each change is small and tested; works on cloud sessions and Actions alike. **Chosen.**
- B. Shims around an unchanged factory (`DAYLIGHT_GH` pointed at a `gh`→REST translator, a hook that pushes `.daylight/`). Least code, but brittle argument parsing, and it cannot change how the run ends. Rejected.
- C. GitHub Actions only. Avoids the proxy but needs API-key billing and loses the conversational brainstorm. Kept as the fallback host; A runs there unchanged.

## Design

### 1. Config

- New top-level key `runtime: "local" | "cloud"` (schema + defaults, default `local`).
- `deploy.target` gains `"remote"`. In `runtime: cloud` it must be `remote`; preflight refuses otherwise.
- New `deploy.remote` block (used only when `target: remote`):
  - `workflow`: file name of the deploy workflow (default `deploy-cloudrun.yml`)
  - `timeout_s`: longest wait for that workflow (default 1200)
  - `url_output`: how the live URL is reported (see §4)
- `doctor` warns when `CLAUDE_CODE_REMOTE` is set and `runtime` is `local`.

### 2. GitHub transport (`plugin/src/github.ts`, new)

One interface for every GitHub call the factory makes today:

| Operation | Today (local impl keeps this) | Cloud impl (REST via `gh api`) |
|---|---|---|
| open PR for branch (state, url, head sha) | `gh pr view --json` (pr.ts:55, ci.ts:53) | `GET /repos/{o}/{r}/pulls?head={o}:{branch}&state=all` |
| create PR | `gh pr create` (pr.ts:72, dream.ts:57) | `POST /pulls` |
| edit PR body | `gh pr edit` (pr.ts:69,81) | `PATCH /pulls/{n}` |
| merge PR (squash, pinned head) | `gh pr merge --squash --delete-branch --match-head-commit` (pr.ts:99) | `PUT /pulls/{n}/merge` with `merge_method: squash, sha: head`; **no branch deletion** |
| check rollup for head | `statusCheckRollup` (ci.ts:53) | `GET /commits/{sha}/check-runs` + `GET /commits/{sha}/status`, normalised to today's rollup shape |
| workflow runs for head | `gh run list --commit` (ci.ts:30) | `GET /actions/runs?head_sha={sha}` |
| failed job logs | `gh run view --log-failed` (ci.ts:133) | `GET /actions/runs/{id}/jobs` then `GET /actions/jobs/{id}/logs` for failed jobs, trimmed the same way |
| issue | `gh issue view --json` (workitem.ts:17) | `GET /issues/{n}` |
| create repo | `gh repo create --private` (init.ts:94) | not used in cloud (repo is created by the wrapper bootstrap, on the laptop) |

- Owner/repo come from config `github.repo` when set, else from `git remote get-url origin`. The cloud spike is extended to print the remote URL inside a cloud session; if the proxy rewrites it to a non-github.com form, the parser in `pipeline.ts` (~line 106) is extended to read it, or `github.repo` becomes required in cloud runtime.
- Everything else (green = two consecutive reads, required checks, `hasPrWorkflow` reading workflow files from git) stays above the interface, unchanged.
- `DAYLIGHT_GH` keeps working as the stub for both impls, so the existing test style carries over; cloud tests stub `gh api` responses.
- Selected by `runtime`. The REST impl is also usable locally (it is only REST), which makes it testable without a cloud session.

### 3. Run-state store (`plugin/src/statestore.ts`, new)

- Local: today's `.daylight/` on disk, nothing else.
- Cloud: state goes to a **private companion repo** `<owner>/<app>-daylight-state` (decided by the user: the app repo is public, the build record is not). Config: `state.repo` (default `<origin owner>/<origin repo>-daylight-state`); the bootstrap creates it and the cloud session is given both repos.
- What is saved — everything a fresh VM needs to continue: `run-state.json`, `state.json` (gate decisions), `plan.json`, `inputs/`, `escalations/`, `stop/` counters, `gate-request.md`, `audit/`, `trace.json`, `reviews/`, `pr-body.md`, `handoff.json`, `reports/`. Not saved: worktrees, sensor caches, `run.lock`. The builder confirms the list against every file `pipeline.ts` reads on `--resume`; a file read on resume and missing from the list is a bug.
- When: after every checkpoint save (`pipeline.ts:133 save()`), after each task merges into the run branch, at every gate request and at the final result. Each save commits the filtered copy to branch `run/<run>` of the state repo (temporary index, git plumbing; working tree untouched) **and pushes the app repo's run branch `daylight/run-<run>`** to origin, so the code and the state stay in step.
- Resume granularity: from the last finished phase or task. A task interrupted mid-attempt is redone from its start.
- Before pushing, the existing `secrets` sensor scans the copy; a hit blocks the push and stops the run for a human.
- On `--resume` with no local `.daylight/run-state.json`, the store fetches `run/<run>` from the state repo and the run branch from origin, and restores both, so a fresh VM continues the run.
- A failed push is audited and retried at the next save; it never fails the run by itself, but the final result is not reported `done` until a push has succeeded.
- `DAYLIGHT_RUN` is required in cloud runtime (preflight refuses the date default), so branch names never collide.

### 4. End of run (delivery)

Local: unchanged (merge, then `docker compose` deploy + smoke on this machine).

Cloud (`deploy.target: remote`), after Gate 2 is satisfied:

1. **Pre-merge container check** — the existing `[run]` path: `docker compose up`, health, smoke against localhost, down, on the VM. If Docker is unavailable, preflight fails (not a silent skip).
2. **Merge** via the transport (squash, pinned to the checked head). Same refusal rules as today (checks green, Gate 2 satisfied). With `--handoff pr` the run stops at review-ready as today, and the deploy happens when a person merges.
3. **Wait for the deploy workflow** — find the run of `deploy.remote.workflow` for the squash-merge commit on the base branch; wait up to `deploy.remote.timeout_s`.
4. **Result** — green: read the service URL, audit `x_deploy_result` with `ok: true`, url, merge sha, and return `stage: "done"`. Red or timeout: `stopHuman('deploy', ...)` with the failed job log in `gate-request.md`.

The live smoke test runs **inside the deploy workflow** (it has the URL and network access), not in the factory. The URL is published as a workflow job summary line `DAYLIGHT_URL=<url>` that the factory reads from the job log (`url_output: "log-line"`, the only v1 mode).

### 4a. When a cloud run stops for a person

- The person acts in a **new cloud session** (or by firing the routine) with the same `DAYLIGHT_RUN` and `--resume`; the run-state store restores the run. Restarting after a reclaimed VM is also manual in v1.
- `daylight approve pr` / `reject` in cloud runtime: `approve pr` merges via the transport and then waits for the deploy workflow (§4 steps 3–4); it never runs local `docker compose` deploy. `approve.ts` is in scope. Both save state afterwards.
- Gate decisions recorded on a laptop are not supported in cloud runtime (the laptop has no state); `approve`/`reject` refuse when `runtime: cloud` and no restored state exists.

### 5. App conventions in cloud runtime

- **One service, one image.** The deploy workflow builds the root `Dockerfile`. `docker-compose.yml` exists only for the pre-merge check on the VM and must define exactly one service built from that Dockerfile; preflight and plan lint refuse extra services (no database sidecars in v1). In `delivery.ts`, `target: remote` runs the compose check exactly like `local` does today.

Cloud Run imposes two things the generated app must do; they are added to the generator guidance and checked:

- The service listens on `$PORT` (default 8080 when unset).
- The smoke script targets `$BASE_URL` (default `http://localhost:<port>`), so the same script runs pre-merge on the VM and post-deploy against Cloud Run.

The `docs` sensor already requires `.env_template`; `PORT` and `BASE_URL` must appear in it.

### 6. `init` changes

- `--visibility public|private` (default `private`; today's behaviour). Used by the wrapper bootstrap.
- `--runtime cloud` writes `runtime: cloud`, `deploy.target: remote` and the `deploy.remote` defaults.
- `init` does **not** write the Cloud Run workflow (GCP-specific; that is the wrapper's job). It keeps writing `daylight-ci.yml`.

### 7. Wrapper repo `daylight_v3.0`

Contains no factory code; depends on Daylight at a pinned commit.

- `env/setup.sh` — cloud environment setup script: install Node 24 first on `PATH`, clone Daylight at the pinned SHA to a fixed path, `npm ci`, check `docker info`.
- `bootstrap/new-app.sh <name>` — run on the laptop: `gh repo create --public`, `daylight init --stack … --gates 0 --runtime cloud --visibility public`, copy `deploy-cloudrun.yml` into `.github/workflows/`, run `gcp/setup.sh`, commit and push the baseline, create the private `<name>-daylight-state` repo, and protect `main` with **required status checks only (the `daylight-ci` checks), no required review**, so 0-gate runs can merge on their own.
- `gcp/setup.sh` — idempotent: enable Run, Artifact Registry and IAM APIs; create an Artifact Registry repo; a deploy service account (`roles/run.admin`, `roles/artifactregistry.writer`, `roles/iam.serviceAccountUser`); a Workload Identity pool/provider restricted to this GitHub repo **and the `main` ref**; set repo variables `GCP_PROJECT`, `GCP_REGION`, `GCP_WIF_PROVIDER`, `GCP_DEPLOY_SA`, `GCP_AR_REPO`. No keys created.
- `templates/deploy-cloudrun.yml` — on push to `main`: `google-github-actions/auth` (WIF) → build and push the image → `google-github-actions/deploy-cloudrun` (unauthenticated access on, since the app is public) → run the smoke command with `BASE_URL` set to the service URL → print `DAYLIGHT_URL=<url>`.
- `routine/prompt.md` — the saved routine prompt: treat the payload as the PRD path or text; set `DAYLIGHT_RUN` from the session id; run `/daylight:goal prd.md --agents`; on stop, make sure state is pushed.
- `README.md` — the end-to-end flow below.

### End-to-end flow (what the user does)

1. Once: create the cloud environment with `env/setup.sh`; have a GCP project with billing.
2. Per app, on the laptop: `bootstrap/new-app.sh my-app` → public repo, baseline, GCP wiring.
3. Brainstorm: in a claude.ai/code session on that repo (or locally), `/daylight:brainstorm "<idea prompt>" ` with the research prompt / reference URLs; approve and commit `prd.md`.
4. Build: in a cloud session (or fire the routine), `/daylight:goal prd.md --agents`. Close the laptop.
5. Result: a merged PR, a green deploy workflow, and the Cloud Run URL in the run summary and on `daylight/state/<run>`.

## Order of work

0. **Run the nested-claude spike in a cloud session** (user), extended to print `git remote get-url origin`. If it fails, the host becomes GitHub Actions; steps 1–5 are unchanged except for one open item: a PR opened or merged with `GITHUB_TOKEN` does not trigger other workflows, so the Actions host needs a GitHub App or fine-grained token for the transport. That is designed only if the fallback is needed.
1. Config keys + preflight rules.
2. GitHub transport (local impl = refactor of today's calls with no behaviour change; REST impl).
3. Run-state store.
4. Cloud delivery path in `pipeline.ts`.
5. `init` flags + app conventions (`$PORT`, `$BASE_URL`).
6. Wrapper repo.
7. Live verification on a throwaway public repo and GCP project, following the report's test ladder.

## Left to the builder

- Internal shape of the interfaces and file names beyond those named above.
- Pagination, retry and rate-limit handling for REST calls (follow ci.ts's existing read-twice semantics).
- How log trimming for failed jobs matches today's `--log-failed` output size.
- Exact `gcloud` commands and action versions in the wrapper (pin action versions by SHA).
