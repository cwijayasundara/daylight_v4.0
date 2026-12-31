#!/usr/bin/env bash
# shellcheck disable=SC2016  # backticks are matched literally
# routine/prompt.md must read the fields the factory writes: cli run --summary-out nests the Result under "result".
set -euo pipefail
here="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
f="$here/routine/prompt.md"
fail=0
ok() { echo "PASS: $1"; }
bad() { echo "FAIL: $1"; fail=1; }
check() { local name="$1"; shift; if "$@" >/dev/null 2>&1; then ok "$name"; else bad "$name"; fi; }

check "summary outcome read from result" grep -qF '`result` field: `{ok, stage, msg, report}`' "$f"
check "success is result.stage done with result.ok true" grep -qF '`result.stage` `done` with `result.ok` `true`' "$f"
if grep -qF 'JSON of the form `{ok, stage, msg}`' "$f"; then bad "no top-level {ok, stage, msg} shape"; else ok "no top-level {ok, stage, msg} shape"; fi
check "uses --summary-out .daylight/summary.json" grep -qF -- '--summary-out .daylight/summary.json' "$f"

exit $fail
