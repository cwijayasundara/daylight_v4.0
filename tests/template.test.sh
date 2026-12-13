#!/usr/bin/env bash
# shellcheck disable=SC2016  # ${{ }} expressions are matched literally
set -euo pipefail
here="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
f="$here/templates/deploy-cloudrun.yml"
fail=0
ok() { echo "PASS: $1"; }
bad() { echo "FAIL: $1"; fail=1; }
check() { local name="$1"; shift; if "$@" >/dev/null 2>&1; then ok "$name"; else bad "$name"; fi; }

[ -f "$f" ] || { bad "template exists"; exit 1; }
ok "template exists"

# YAML parse: PyYAML if importable, else Ruby's YAML, else skipped (grep checks below still run)
if python3 -c 'import yaml' 2>/dev/null; then
  check "YAML parses (PyYAML)" python3 -c 'import sys,yaml; yaml.safe_load(open(sys.argv[1]))' "$f"
elif command -v ruby >/dev/null 2>&1; then
  check "YAML parses (ruby)" ruby -ryaml -e 'YAML.load_file(ARGV[0])' "$f"
else
  echo "SKIP: no YAML parser available"
fi

# triggers: only push to main and workflow_dispatch
check "triggers are push+workflow_dispatch only" python3 -I - "$f" <<'PY'
import re, sys
lines = open(sys.argv[1]).read().split("\n")
i = lines.index("on:")
block = []
for l in lines[i+1:]:
    if l and not l.startswith(" "): break
    block.append(l)
keys = [l.strip() for l in block if re.match(r"^  \S", l)]
assert keys == ["push:", "workflow_dispatch:"], keys
assert any(l.strip() == "branches: [main]" for l in block), block
PY
check "permissions id-token write" grep -qE '^  id-token: write$' "$f"
check "permissions contents read" grep -qE '^  contents: read$' "$f"
check "step auth" grep -qE '^      - name: auth$|^        id: auth$' "$f"
check "step build & push" grep -qF 'name: build & push' "$f"
check "step deploy-cloudrun" grep -qF 'google-github-actions/deploy-cloudrun@' "$f"
check "deploy id is deploy" grep -qE '^        id: deploy$' "$f"
check "flags --allow-unauthenticated" grep -qE '^\s+flags: --allow-unauthenticated$' "$f"
if grep -qE '^\s+env_vars:' "$f"; then bad "no env_vars"; else ok "no env_vars"; fi
check "smoke BASE_URL from deploy url" grep -qF 'BASE_URL: ${{ steps.deploy.outputs.url }}' "$f"
if grep -qE '\byq\b' "$f"; then bad "no yq dependency"; else ok "no yq dependency"; fi
check "final step echoes DAYLIGHT_URL" grep -qF 'echo "DAYLIGHT_URL=${{ steps.deploy.outputs.url }}"' "$f"
check "service name is repo name" grep -qF 'service: ${{ github.event.repository.name }}' "$f"
check "image path" grep -qF '${{ vars.GCP_REGION }}-docker.pkg.dev/${{ vars.GCP_PROJECT }}/${{ vars.GCP_AR_REPO }}/${{ github.event.repository.name }}:${{ github.sha }}' "$f"
check "WIF vars used" grep -qF 'workload_identity_provider: ${{ vars.GCP_WIF_PROVIDER }}' "$f"
if grep -qE 'credentials_json|secrets\.' "$f"; then bad "no key/secret credentials"; else ok "no key/secret credentials"; fi

# yget JOB [STEP]: the job's needs/if (no STEP) or the named step's run: script, via PyYAML if importable, else Ruby's YAML
yget() {
  if python3 -c 'import yaml' 2>/dev/null; then
    python3 -c 'import sys,yaml
j = yaml.safe_load(open(sys.argv[1]))["jobs"][sys.argv[2]]
if len(sys.argv) > 3: print(next(s for s in j["steps"] if s.get("name") == sys.argv[3])["run"], end="")
else: print(j.get("needs", ""), j.get("if", ""), sep="|")' "$f" "$@"
  else
    ruby -ryaml -e 'j = YAML.load_file(ARGV[0])["jobs"][ARGV[1]]
if ARGV[2] then print j["steps"].find { |s| s["name"] == ARGV[2] }["run"] else puts [j["needs"], j["if"]].join("|") end' "$f" "$@"
  fi
}

# deploy job is skipped when the checkout has no Dockerfile (the baseline push)
check "check job reports Dockerfile presence" grep -qF 'dockerfile: ${{ steps.dockerfile.outputs.present }}' "$f"
check "deploy job needs check and runs only with a Dockerfile" test "$(yget deploy)" = "check|needs.check.outputs.dockerfile == 'true'"
dfcheck="$(yget check 'dockerfile present')"
for case in with without; do
  d="$(mktemp -d)"; [ "$case" = with ] && : > "$d/Dockerfile"
  ( cd "$d" && GITHUB_OUTPUT="$d/out" bash -c "$dfcheck" )
  want=false; [ "$case" = with ] && want=true
  check "dockerfile check $case Dockerfile -> present=$want" grep -qx "present=$want" "$d/out"
done

# the smoke step reads deploy.smoke_command from an init-shaped daylight.yaml and runs it against BASE_URL
smoke="$(yget deploy smoke)"
d="$(mktemp -d)"
printf 'gates:\n  design: { approver: agent }\ndeploy:\n  target: remote\n  smoke_command: "echo smoked \\"$BASE_URL\\" > smoke.out"\nruntime: cloud\n' > "$d/daylight.yaml"
if ( cd "$d" && BASE_URL=https://app.a.run.app bash -c "$smoke" ) >/dev/null 2>&1; then ok "smoke step exits 0"; else bad "smoke step exits 0"; fi
check "smoke ran nested deploy.smoke_command with BASE_URL" grep -qx 'smoked https://app.a.run.app' "$d/smoke.out"
d2="$(mktemp -d)"
printf 'deploy:\n  target: remote\nsmoke_command: "true"\n' > "$d2/daylight.yaml"
if ( cd "$d2" && BASE_URL=u bash -c "$smoke" ) >/dev/null 2>&1; then bad "no deploy.smoke_command fails the step"; else ok "no deploy.smoke_command fails the step"; fi
err="$( ( cd "$d2" && BASE_URL=u bash -c "$smoke" ) 2>&1 || true)"
check "failure names deploy.smoke_command" grep -q 'deploy.smoke_command is not set' <<<"$err"
d3="$(mktemp -d)"
printf 'deploy:\n  target: remote\n  smoke_command: "exit 3"\n' > "$d3/daylight.yaml"
if ( cd "$d3" && BASE_URL=u bash -c "$smoke" ) >/dev/null 2>&1; then bad "a failing smoke command fails the step"; else ok "a failing smoke command fails the step"; fi
if grep -qE "^\s+if: steps\.smoke_cfg" "$f"; then bad "smoke is never skipped silently"; else ok "smoke is never skipped silently"; fi

# the smoke step runs with the app's own toolchain and dependencies (the runner is bare otherwise)
check "setup-node 24 only when package.json exists" python3 -I - "$f" <<'PY'
import re, sys
t = open(sys.argv[1]).read()
m = re.search(r"- uses: actions/setup-node@[0-9a-f]{40} # v\S+\n\s+if: hashFiles\('package.json'\) != ''\n\s+with:\n\s+node-version: 24\n", t)
assert m, "setup-node step"
PY
check "setup-uv only when pyproject.toml exists" python3 -I - "$f" <<'PY'
import re, sys
t = open(sys.argv[1]).read()
assert re.search(r"- uses: astral-sh/setup-uv@[0-9a-f]{40} # v\S+\n\s+if: hashFiles\('pyproject.toml'\) != ''\n", t), "setup-uv step"
PY
check "dependencies are installed before the smoke step" python3 -I - "$f" <<'PY'
import sys
t = open(sys.argv[1]).read()
i, s = t.find("name: install app dependencies"), t.find("name: smoke")
assert 0 <= i < s, (i, s)
PY
deps="$(yget deploy 'install app dependencies')"
stubs="$(mktemp -d)"
for tool in npm uv; do printf '#!/bin/bash\necho "%s $*" >> "$CALLS"\n' "$tool" > "$stubs/$tool"; chmod +x "$stubs/$tool"; done
runDeps() { ( cd "$1" && CALLS="$1/calls" GITHUB_PATH="$1/path" PATH="$stubs:$PATH" bash -c "$deps" ) >/dev/null 2>&1; }
d="$(mktemp -d)"; echo '{}' > "$d/package.json"; echo '{}' > "$d/package-lock.json"
if runDeps "$d"; then check "ts with lockfile: npm ci" grep -qx 'npm ci' "$d/calls"; else bad "ts with lockfile: deps step exits 0"; fi
d="$(mktemp -d)"; echo '{}' > "$d/package.json"
if runDeps "$d"; then check "ts without lockfile: npm install" grep -qx 'npm install' "$d/calls"; else bad "ts without lockfile: deps step exits 0"; fi
d="$(mktemp -d)"; : > "$d/pyproject.toml"
if runDeps "$d"; then
  check "python: uv sync" grep -qx 'uv sync' "$d/calls"
  check "python: .venv/bin added to PATH for the smoke step" grep -qx "$d/.venv/bin" "$d/path"
else bad "python: deps step exits 0"; fi
d="$(mktemp -d)"; : > "$d/Cargo.toml"
if runDeps "$d"; then
  if [ -s "$d/calls" ]; then bad "rust: nothing extra installed"; else ok "rust: nothing extra installed"; fi
else bad "rust: deps step exits 0"; fi

n_uses="$(grep -cE '^\s*-?\s*uses:' "$f" || true)"
n_pinned="$(grep -cE '^\s*-?\s*uses: [A-Za-z0-9_./-]+@[0-9a-f]{40} +# v[0-9]+\.[0-9]+\.[0-9]+$' "$f" || true)"
if [ "$n_uses" -gt 0 ] && [ "$n_uses" = "$n_pinned" ]; then ok "every uses: pinned to 40-char SHA ($n_uses)"; else bad "every uses: pinned to 40-char SHA ($n_pinned/$n_uses)"; fi

exit $fail
