#!/usr/bin/env bash
set -euo pipefail
here="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
fail=0
ok() { echo "PASS: $1"; }
bad() { echo "FAIL: $1"; fail=1; }
check() { local name="$1"; shift; if "$@" >/dev/null 2>&1; then ok "$name"; else bad "$name"; fi; }

# $1 = tmp dir. Builds a copy of the wrapper with the REAL gcp/setup.sh (mode kept),
# plus stub gh/gcloud/git/node first on PATH. Every call is appended to $1/log.
mk() {
  local t="$1"
  mkdir -p "$t/bin" "$t/wrapper/bootstrap" "$t/wrapper/gcp" "$t/wrapper/templates" "$t/work" "$t/daylight/plugin/src"
  : > "$t/log"
  cp -p "$here/bootstrap/new-app.sh" "$t/wrapper/bootstrap/new-app.sh"
  cp -p "$here/gcp/setup.sh" "$t/wrapper/gcp/setup.sh"
  cp "$here/templates/deploy-cloudrun.yml" "$t/wrapper/templates/deploy-cloudrun.yml"
  cat > "$t/bin/gcloud" <<EOS
#!/usr/bin/env bash
echo "gcloud \$*" >> "$t/log"
case "\$*" in
  *"providers describe"*--format*) echo "projects/1/locations/global/workloadIdentityPools/github/providers/\$5";;
  *"pools describe"*--format*) echo "projects/1/locations/global/workloadIdentityPools/github";;
  *" describe "*) exit 1;;
esac
exit 0
EOS
  cat > "$t/bin/gh" <<EOS
#!/usr/bin/env bash
echo "gh \$*" >> "$t/log"
case "\$*" in
  "api user"*) echo owner;;
  "repo create "*--clone*) mkdir -p "\$3";;
  *"--input -"*) cat >> "$t/log";;
esac
exit 0
EOS
  cat > "$t/bin/git" <<EOS
#!/usr/bin/env bash
echo "git \$*" >> "$t/log"
exit 0
EOS
  cat > "$t/bin/node" <<EOS
#!/usr/bin/env bash
echo "node \$*" >> "$t/log"
mkdir -p .github/workflows
if [ "\$CI_MODE" = named ]; then
  printf 'name: ci\njobs:\n  lint:\n    runs-on: ubuntu-latest\n  build:\n    name: Build and test\n    runs-on: ubuntu-latest\n' > .github/workflows/daylight-ci.yml
fi
exit 0
EOS
  chmod +x "$t/bin/"*
}

run() { # $1 = tmp, $2 = CI_MODE (named|none); args follow
  local t="$1" mode="$2"; shift 2
  ( cd "$t/work" && env -i PATH="$t/bin:/usr/bin:/bin" HOME="$t" DAYLIGHT="$t/daylight" CI_MODE="$mode" \
      bash "$t/wrapper/bootstrap/new-app.sh" "$@" 2>&1 )
}

t="$(mktemp -d)"; mk "$t"
if out="$(run "$t" named my-app --stack python --project P --region R)"; then ok "bootstrap exits 0"; else bad "bootstrap exits 0"; echo "$out"; fi
log="$t/log"
prev=0; i=0
for pat in '^gh repo create my-app --public --clone' \
           '^node .*/plugin/src/cli.ts init --stack python --gates 0 --runtime cloud$' \
           '^gcloud services enable ' \
           '^gcloud iam workload-identity-pools providers create-oidc gh-my-app ' \
           '^gh variable set GCP_WIF_PROVIDER --body projects/1/locations/global/workloadIdentityPools/github/providers/gh-my-app --repo owner/my-app$' \
           '^gh repo create my-app-daylight-state --private' \
           '^git commit .*initial baseline' \
           '^git push -u origin main' \
           '^gh api -X PUT repos/owner/my-app/branches/main/protection'; do
  i=$((i+1))
  n="$(grep -nE -- "$pat" "$log" | head -1 | cut -d: -f1 || true)"
  if [ -n "$n" ] && [ "$n" -gt "$prev" ]; then ok "step $i in order: $pat"; prev="$n"; else bad "step $i in order: $pat"; fi
done
check "does not pass --github/--visibility to init" bash -c "! grep -E '^node .*(--github|--visibility)' '$log'"
check "copies deploy workflow" cmp -s "$t/work/my-app/.github/workflows/deploy-cloudrun.yml" "$here/templates/deploy-cloudrun.yml"
check "contexts: job key when no name" grep -q '"lint"' "$log"
check "contexts: job name when set" grep -q '"Build and test"' "$log"
check "required_pull_request_reviews null" grep -q '"required_pull_request_reviews": *null' "$log"
check "enforce_admins false" grep -q '"enforce_admins": *false' "$log"

check "runs the real gcp/setup.sh" grep -q '^gcloud iam workload-identity-pools create github' "$log"

# scripts are executable in the git index (a fresh clone runs them directly)
for s in bootstrap/new-app.sh gcp/setup.sh env/setup.sh tests/*.sh; do
  check "$s is 100755 in git" bash -c "git -C '$here' ls-files -s -- '$s' | grep -q '^100755 '"
done

# stack defaults to ts
t4="$(mktemp -d)"; mk "$t4"
if out="$(run "$t4" named my-app --project P --region R)"; then ok "default stack run exits 0"; else bad "default stack run exits 0"; echo "$out"; fi
check "default stack is ts" grep -qE '^node .* init --stack ts --gates 0 --runtime cloud$' "$t4/log"

# a stack the factory does not know is refused before any call
t5="$(mktemp -d)"; mk "$t5"
if out="$(run "$t5" named my-app --stack node --project P --region R)"; then bad "unknown stack refused"; else ok "unknown stack refused"; fi
check "unknown stack names the choices" grep -q 'ts, python or rust' <<<"$out"
check "unknown stack makes no calls" bash -c "! grep -q . '$t5/log'"

# no daylight-ci.yml: hard error before anything is pushed or protected
t2="$(mktemp -d)"; mk "$t2"
if out="$(run "$t2" none my-app --stack python --project P --region R)"; then bad "no-ci run fails"; else ok "no-ci run fails"; fi
check "error names daylight-ci.yml" grep -qi 'error.*daylight-ci.yml' <<<"$out"
check "no-ci: no push" bash -c "! grep -q '^git push' '$t2/log'"
check "no-ci: no branch protection" bash -c "! grep -q 'branches/main/protection' '$t2/log'"
check "no-ci: no GCP setup" bash -c "! grep -q '^gcloud' '$t2/log'"

# refuses non-empty target
t3="$(mktemp -d)"; mk "$t3"; mkdir -p "$t3/work/my-app"; echo x > "$t3/work/my-app/file"
if run "$t3" named my-app --stack python --project P --region R >/dev/null 2>&1; then bad "refuses non-empty target dir"; else ok "refuses non-empty target dir"; fi
check "refusal makes no calls" bash -c "! grep -q . '$t3/log'"

# arg validation
if run "$t" named other --stack python >/dev/null 2>&1; then bad "missing args rejected"; else ok "missing args rejected"; fi

exit $fail