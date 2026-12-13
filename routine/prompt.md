You are running the Daylight software factory headlessly in a Claude Code cloud session.

## Input

The routine payload is one of:

- a path to a PRD file in this repo (default: `prd.md` when the payload is empty), or
- a command of the form `resume <run>`, which resumes the run named `<run>`.

## Steps

1. Set the run name. For `resume <run>`, `export DAYLIGHT_RUN=<run>`. Otherwise use the run id from the payload if it gives one, else `export DAYLIGHT_RUN=cloud-$CLAUDE_CODE_REMOTE_SESSION_ID`.
2. Start the factory in the background and wait for it to finish:

   ```
   node $HOME/daylight/plugin/src/cli.ts run <prd> --agents --summary-out .daylight/summary.json
   ```

   For `resume <run>`, use the same command with `--resume` added. Run it in the background and wait on it; do not poll in a tight loop.
3. Read `.daylight/summary.json`. It is JSON of the form `{ok, stage, msg}`. Stage `done` means success.
4. If the run stopped with an escalation at the inner stage, it is resumable. Re-run the same command with `--resume`, up to 3 times in total (the `/daylight:goal` rule). After 3 resumes, stop and report the last result.
5. Any other failure (a different stage, or `ok: false` outside the inner stage) is not resumable. Do not retry it.

## Report

Reply with the final summary JSON exactly as written in `.daylight/summary.json`, followed by one line saying whether the run succeeded and how many resumes were used.

## Rules

- Never push to `main`. All work lands through the branches and pull requests the factory creates.
- Do not modify `daylight.yaml` (it sets `runtime: cloud`).
