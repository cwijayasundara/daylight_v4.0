#!/usr/bin/env bash
set -euo pipefail
here="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
fail=0
ok() { echo "PASS: $1"; }
bad() { echo "FAIL: $1"; fail=1; }
check() { local name="$1"; shift; if "$@" >/dev/null 2>&1; then ok "$name"; else bad "$name"; fi; }

# $1 = tmp dir. Stub gcloud: "describe" exits 0 only when EXISTS=1 (the pool also when POOL_EXISTS=1); everything else exits 0.
mk() {
  mkdir -p "$1/bin"
  : > "$1/log"
  cat > "$1/bin/gcloud" <<'EOS'
#!/usr/bin/env bash
echo "gcloud $*" >> "$(dirname "$0")/../log"
case "$*" in
  *providers\ describe*--format*) echo "projects/123/locations/global/workloadIdentityPools/github/providers/$5"; exit 0;;
  *pools\ describe*--format*) echo "projects/123/locations/global/workloadIdentityPools/github"; exit 0;;
  *pools\ describe*) [ "${EXISTS:-0}" = 1 ] || [ "${POOL_EXISTS:-0}" = 1 ] && exit 0 || exit 1;;
  *" describe "*) [ "${EXISTS:-0}" = 1 ] && exit 0 || exit 1;;
esac
exit 0
EOS
  cat > "$1/bin/gh" <<EOS
#!/usr/bin/env bash
echo "gh \$*" >> "$1/log"
exit 0
EOS
  chmod +x "$1/bin/gcloud" "$1/bin/gh"
}

run() { # $1 = tmp dir, $2 = EXISTS, $3 = repo (default owner/app), $4 = POOL_EXISTS
  env -i PATH="$1/bin:/usr/bin:/bin" EXISTS="$2" POOL_EXISTS="${4:-0}" bash "$here/gcp/setup.sh" --project P --region R --repo "${3:-owner/app}" 2>&1
}

t="$(mktemp -d)"; mk "$t"
if out="$(run "$t" 0)"; then ok "setup exits 0 on fresh project"; else bad "setup exits 0 on fresh project"; echo "$out"; fi
log="$t/log"
check "enables the four APIs" grep -qE '^gcloud services enable run.googleapis.com artifactregistry.googleapis.com iam.googleapis.com iamcredentials.googleapis.com( |$)' "$log"
check "creates AR repo daylight" grep -qE '^gcloud artifacts repositories create daylight .*--location[= ]R' "$log"
check "creates deploy SA" grep -qE '^gcloud iam service-accounts create daylight-deploy' "$log"
for role in roles/run.admin roles/artifactregistry.writer roles/iam.serviceAccountUser; do
  check "binds $role" grep -qE "add-iam-policy-binding.*$role|$role.*add-iam-policy-binding" "$log"
done
check "creates WIF pool github" grep -qE 'workload-identity-pools create github' "$log"
check "creates per-repo WIF provider gh-app" grep -qE 'workload-identity-pools providers create-oidc gh-app ' "$log"
check "GCP_WIF_PROVIDER names the per-repo provider" grep -qF 'gh variable set GCP_WIF_PROVIDER --body projects/123/locations/global/workloadIdentityPools/github/providers/gh-app --repo owner/app' "$log"
check "provider attribute-condition restricts repo and main" grep -qF -- "--attribute-condition=assertion.repository=='owner/app' && assertion.ref=='refs/heads/main'" "$log"
check "binds SA to the repo principalSet" grep -qE 'add-iam-policy-binding daylight-deploy@P.iam.gserviceaccount.com.*workloadIdentityUser.*principalSet://.*attribute.repository/owner/app' "$log"
for v in GCP_PROJECT GCP_REGION GCP_WIF_PROVIDER GCP_DEPLOY_SA GCP_AR_REPO; do
  check "sets repo variable $v" grep -qE "^gh variable set $v .*--repo owner/app" "$log"
done
check "GCP_DEPLOY_SA value" grep -qF 'gh variable set GCP_DEPLOY_SA --body daylight-deploy@P.iam.gserviceaccount.com' "$log"
check "GCP_AR_REPO value" grep -qF 'gh variable set GCP_AR_REPO --body daylight' "$log"
if grep -q 'service-accounts keys create' "$log"; then bad "never creates SA keys"; else ok "never creates SA keys"; fi
if grep -q 'keys create' "$here/gcp/setup.sh"; then bad "script text has no keys create"; else ok "script text has no keys create"; fi

# idempotent re-run: everything exists
t2="$(mktemp -d)"; mk "$t2"
if out="$(run "$t2" 1)"; then ok "re-run exits 0"; else bad "re-run exits 0"; echo "$out"; fi
if grep -E ' create(-oidc)? ' "$t2/log" | grep -v '^gh '; then bad "re-run makes no create calls"; else ok "re-run makes no create calls"; fi
check "re-run still sets repo variables" grep -q '^gh variable set GCP_PROJECT' "$t2/log"

# a second app in the same project: shared pool, its own provider scoped to its own repo
t3="$(mktemp -d)"; mk "$t3"
if out="$(run "$t3" 0 owner/other 1)"; then ok "second app exits 0"; else bad "second app exits 0"; echo "$out"; fi
if grep -q 'workload-identity-pools create ' "$t3/log"; then bad "second app reuses the pool"; else ok "second app reuses the pool"; fi
check "second app creates provider gh-other" grep -qE 'providers create-oidc gh-other ' "$t3/log"
check "second app's provider is scoped to its repo" grep -qF -- "--attribute-condition=assertion.repository=='owner/other' && assertion.ref=='refs/heads/main'" "$t3/log"
if grep -q "assertion.repository=='owner/app'" "$t3/log"; then bad "second app does not touch the first app's provider"; else ok "second app does not touch the first app's provider"; fi
check "second app GCP_WIF_PROVIDER is gh-other" grep -qF 'gh variable set GCP_WIF_PROVIDER --body projects/123/locations/global/workloadIdentityPools/github/providers/gh-other --repo owner/other' "$t3/log"

# provider id derivation: lowercase, [a-z0-9-], at most 32 chars, no trailing hyphen
pid() { local d; d="$(mktemp -d)"; mk "$d"; run "$d" 0 "$1" >/dev/null 2>&1 || true; grep -oE 'providers create-oidc [^ ]+' "$d/log" | awk '{print $3}'; }
check "id lowercases and maps . and _ to -" test "$(pid Owner/My_App.Web)" = gh-my-app-web
check "id truncated to 32 chars" test "$(pid o/My_Very.Long-Application-Name-That-Exceeds)" = gh-my-very-long-application-name
check "id drops a trailing hyphen after truncation" test "$(pid o/abcdefghijklmnopqrstuvwxyzab-cd)" = gh-abcdefghijklmnopqrstuvwxyzab

# argument validation
if env -i PATH="$t/bin:/usr/bin:/bin" bash "$here/gcp/setup.sh" --project P >/dev/null 2>&1; then bad "missing args rejected"; else ok "missing args rejected"; fi

exit $fail
