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
check "smoke gated on smoke_command existing" grep -qE "^\s+if: steps\.smoke_cfg\.outputs\.cmd != ''" "$f"
check "smoke_command read via python3 regex" grep -qF 'smoke_command' "$f"
if grep -qE '\byq\b' "$f"; then bad "no yq dependency"; else ok "no yq dependency"; fi
check "final step echoes DAYLIGHT_URL" grep -qF 'echo "DAYLIGHT_URL=${{ steps.deploy.outputs.url }}"' "$f"
check "service name is repo name" grep -qF 'service: ${{ github.event.repository.name }}' "$f"
check "image path" grep -qF '${{ vars.GCP_REGION }}-docker.pkg.dev/${{ vars.GCP_PROJECT }}/${{ vars.GCP_AR_REPO }}/${{ github.event.repository.name }}:${{ github.sha }}' "$f"
check "WIF vars used" grep -qF 'workload_identity_provider: ${{ vars.GCP_WIF_PROVIDER }}' "$f"
if grep -qE 'credentials_json|secrets\.' "$f"; then bad "no key/secret credentials"; else ok "no key/secret credentials"; fi

n_uses="$(grep -cE '^\s*-?\s*uses:' "$f" || true)"
n_pinned="$(grep -cE '^\s*-?\s*uses: [A-Za-z0-9_./-]+@[0-9a-f]{40} +# v[0-9]+\.[0-9]+\.[0-9]+$' "$f" || true)"
if [ "$n_uses" -gt 0 ] && [ "$n_uses" = "$n_pinned" ]; then ok "every uses: pinned to 40-char SHA ($n_uses)"; else bad "every uses: pinned to 40-char SHA ($n_pinned/$n_uses)"; fi

exit $fail
