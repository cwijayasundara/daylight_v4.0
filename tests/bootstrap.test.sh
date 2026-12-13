#!/usr/bin/env bash
set -euo pipefail
here="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
fail=0
ok() { echo "PASS: $1"; }
bad() { echo "FAIL: $1"; fail=1; }
check() { local name="$1"; shift; if "$@" >/dev/null 2>&1; then ok "$name"; else bad "$name"; fi; }

# $1 = tmp dir. Builds a copy of the wrapper whose gcp/setup.sh is a logging stub,
# plus stub gh/git/node first on PATH. Every call is appended to $1/log.
mk() {
  local t="$1"
  mkdir -p "$t/bin" "$t/wrapper/bootstrap" "$t/wrapper/gcp" "$t/wrapper/templates" "$t/work" "$t/daylight/plugin/src"
  : > "$t/log"
  cp "$here/bootstrap/new-app.sh" "$t/wrapper/bootstrap/new-app.sh"
  cp "$here/templates/deploy-cloudrun.yml" "$t/wrapper/templates/deploy-cloudrun.yml"
  cat > "$t/wrapper/gcp/setup.sh" <<EOS
#!/usr/bin/env bash
echo "gcp/setup.sh \$*" >> "$t/log"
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
  chmod +x "$t/bin/"* "$t/wrapper/gcp/setup.sh"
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
           '^gcp/setup.sh --project P --region R --repo owner/my-app$' \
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

# no daylight-ci.yml: warn, empty contexts
t2="$(mktemp -d)"; mk "$t2"
if out="$(run "$t2" none my-app --stack node --project P --region R)"; then ok "no-ci run exits 0"; else bad "no-ci run exits 0"; echo "$out"; fi
check "warns when daylight-ci.yml missing" bash -c "echo '$out' | grep -qi 'warning.*daylight-ci.yml'"
check "protection still applied with empty contexts" grep -q '"contexts": *\[\]' "$t2/log"

# refuses non-empty target
t3="$(mktemp -d)"; mk "$t3"; mkdir -p "$t3/work/my-app"; echo x > "$t3/work/my-app/file"
if run "$t3" named my-app --stack python --project P --region R >/dev/null 2>&1; then bad "refuses non-empty target dir"; else ok "refuses non-empty target dir"; fi
check "refusal makes no calls" bash -c "! grep -q . '$t3/log'"

# arg validation
if run "$t" named other --stack python >/dev/null 2>&1; then bad "missing args rejected"; else ok "missing args rejected"; fi

exit $fail
