#!/usr/bin/env bash
# Create a public app repo wired for Daylight cloud runs and Cloud Run deploys.
# Usage: bootstrap/new-app.sh <app> [--stack S] --project P --region R
# Run from the directory that should contain the new <app> checkout.
set -euo pipefail
here="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
daylight="${DAYLIGHT:-$HOME/daylight}"

app="" stack="node" project="" region=""
while [ $# -gt 0 ]; do
  case "$1" in
    --stack) stack="${2:-}"; shift 2;;
    --project) project="${2:-}"; shift 2;;
    --region) region="${2:-}"; shift 2;;
    -*) echo "unknown argument: $1" >&2; exit 2;;
    *) if [ -z "$app" ]; then app="$1"; shift; else echo "unexpected argument: $1" >&2; exit 2; fi;;
  esac
done
if [ -z "$app" ] || [ -z "$project" ] || [ -z "$region" ]; then
  echo "usage: bootstrap/new-app.sh <app> [--stack S] --project P --region R" >&2
  exit 2
fi
if [ -d "$app" ] && [ -n "$(ls -A "$app")" ]; then
  echo "refusing: $app exists and is not empty" >&2
  exit 1
fi

owner="$(gh api user --jq .login)"

gh repo create "$app" --public --clone
cd "$app"

node "$daylight/plugin/src/cli.ts" init --stack "$stack" --gates 0 --runtime cloud

mkdir -p .github/workflows
cp "$here/templates/deploy-cloudrun.yml" .github/workflows/deploy-cloudrun.yml

"$here/gcp/setup.sh" --project "$project" --region "$region" --repo "$owner/$app"

gh repo create "$app-daylight-state" --private

git add -A
git commit -m "initial baseline"
git branch -M main
git push -u origin main

# Required status checks: job 'name:' if set, else the job key, from daylight-ci.yml.
ci=.github/workflows/daylight-ci.yml
contexts=""
if [ -f "$ci" ]; then
  contexts="$(awk '
    function flush() { if (key != "") { printf "%s\"%s\"", sep, (name != "" ? name : key); sep = ", " } key = ""; name = "" }
    /^jobs:/ { injobs = 1; next }
    injobs && /^[^ #]/ { flush(); injobs = 0 }
    injobs && /^  [A-Za-z0-9_-]+:/ { flush(); key = $1; sub(/:$/, "", key); next }
    injobs && key != "" && /^    name:/ { n = $0; sub(/^    name:[ ]*/, "", n); gsub(/^["\047]|["\047]$/, "", n); name = n }
    END { flush() }
  ' "$ci")"
else
  echo "warning: $ci not found; protecting main with no required status checks" >&2
fi

gh api -X PUT "repos/$owner/$app/branches/main/protection" --input - <<EOF
{
  "required_status_checks": {"strict": false, "contexts": [$contexts]},
  "enforce_admins": false,
  "required_pull_request_reviews": null,
  "restrictions": null
}
EOF

echo "Created $owner/$app. Next: brainstorm a PRD, then run /daylight:goal prd.md --agents in a cloud session."
