#!/usr/bin/env bash
set -euo pipefail
here="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
fail=0
ok() { echo "PASS: $1"; }
bad() { echo "FAIL: $1"; fail=1; }
check() { local name="$1"; shift; if "$@" >/dev/null 2>&1; then ok "$name"; else bad "$name"; fi; }

# $1 = tmp dir. Stub gcloud: "describe" exits 0 only when EXISTS=1; everything else exits 0.
mk() {
  mkdir -p "$1/bin"
  : > "$1/log"
  cat > "$1/bin/gcloud" <<'EOS'
#!/usr/bin/env bash
echo "gcloud $*" >> "$(dirname "$0")/../log"
case "$*" in
  *providers\ describe*--format*) echo "projects/123/locations/global/workloadIdentityPools/github/providers/github"; exit 0;;
  *pools\ describe*--format*) echo "projects/123/locations/global/workloadIdentityPools/github"; exit 0;;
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

run() { # $1 = tmp dir, $2 = EXISTS
  env -i PATH="$1/bin:/usr/bin:/bin" EXISTS="$2" bash "$here/gcp/setup.sh" --project P --region R --repo owner/app 2>&1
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
check "creates WIF provider github" grep -qE 'workload-identity-pools providers create-oidc github' "$log"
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

# argument validation
if env -i PATH="$t/bin:/usr/bin:/bin" bash "$here/gcp/setup.sh" --project P >/dev/null 2>&1; then bad "missing args rejected"; else ok "missing args rejected"; fi

exit $fail
