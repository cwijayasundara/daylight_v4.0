# daylight_v3.0

Wrapper that runs the [Daylight factory](https://github.com/cwijayasundara/daylight-factory) in Claude Code cloud sessions and ships the result to GCP Cloud Run.

## Layout

- `env/setup.sh` - cloud environment setup: installs Node 24 and clones Daylight to `$HOME/daylight` at the commit in `env/DAYLIGHT_REF`.
- `routine/prompt.md` - the saved routine prompt (PRD path or text in, `/daylight:goal prd.md --agents` out).
- `gcp/setup.sh` - one-time keyless GCP setup (Workload Identity Federation) per app repo.
- `templates/deploy-cloudrun.yml` - deploy workflow copied into each app repo.
- `bootstrap/new-app.sh` - creates a public app repo, baseline, GCP wiring and branch protection.

## Prerequisites

- **Cloud spike first.** Run `spikes/cloud-nested-claude` (in the factory repo) in a cloud session. It must pass; if it fails, use GitHub Actions as the host instead of cloud sessions.
- A GCP project with billing, and `gcloud` and `gh` authenticated on your laptop.

## End-to-end flow

1. **Once:** create the cloud environment with `env/setup.sh`; have a GCP project with billing.
2. **Per app, on the laptop:** `bootstrap/new-app.sh my-app --stack python --project P --region R` gives a public repo, baseline commit, GCP wiring, a private `my-app-daylight-state` repo and protection on `main`.
3. **Brainstorm:** in a claude.ai/code session on that repo (or locally), `/daylight:brainstorm "<idea prompt>"` with the research prompt / reference URLs; approve and commit `prd.md`.
4. **Build:** in a cloud session (or fire the routine), `/daylight:goal prd.md --agents`. Close the laptop.
5. **Result:** a merged PR, a green deploy workflow, and the Cloud Run URL in the run summary and on `daylight/state/<run>`.

## Notes

- **Give the cloud session both repos:** the app repo and the private `<app>-daylight-state` repo. Run state lives in the latter.
- **`env/DAYLIGHT_REF` pins the factory commit.** After the factory's `cloud-runtime` branch is merged, update `env/DAYLIGHT_REF` to the merge commit and push that commit to the public `daylight-factory` repo, since `env/setup.sh` clones from there.
- `bootstrap/new-app.sh` locates the factory at `${DAYLIGHT:-$HOME/daylight}`. It refuses to run when `./<app>` exists and is not empty.

## Tests

```
for t in tests/*.test.sh; do bash "$t"; done
```

The tests stub `gh`, `gcloud`, `git`, `node` and the rest; nothing touches the network.
