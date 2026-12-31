#!/usr/bin/env bash
set -euo pipefail
here="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
fail=0
ok() { echo "PASS: $1"; }
bad() { echo "FAIL: $1"; fail=1; }
check() { local name="$1"; shift; if "$@" >/dev/null 2>&1; then ok "$name"; else bad "$name"; fi; }

EMPTY_SHA=e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855 # sha256 of the empty tarball the curl stub writes
mk() { # $1 = tmp dir, $2 = docker exit code, $3 = checksum the SHASUMS256.txt stub lists (default: the real one)
  mkdir -p "$1/bin" "$1/home"
  : > "$1/log"
  for c in git npm curl tar; do
    cat > "$1/bin/$c" <<EOS
#!/usr/bin/env bash
echo "$c \$*" >> "$1/log"
if [ "$c" = curl ]; then
  case "\$*" in
    *SHASUMS256.txt*) printf "%s  node-v24.1.0-headers.tar.xz\\n%s  node-v24.1.0-linux-x64.tar.xz\\n%s  node-v24.1.0-linux-arm64.tar.xz\\n" 0000000000000000000000000000000000000000000000000000000000000000 ${3:-$EMPTY_SHA} ${3:-$EMPTY_SHA};;
    *-o*) out=""; prev=""; for a in "\$@"; do [ "\$prev" = -o ] && out="\$a"; prev="\$a"; done; : > "\$out";;
  esac
fi
if [ "$c" = tar ]; then mkdir -p "$1/home/.node24/bin"; fi
exit 0
EOS
    chmod +x "$1/bin/$c"
  done
  cat > "$1/bin/docker" <<EOS
#!/usr/bin/env bash
echo "docker \$*" >> "$1/log"
exit $2
EOS
  chmod +x "$1/bin/docker"
}

run_setup() { # $1 = tmp dir
  env -i HOME="$1/home" PATH="$1/bin:/usr/bin:/bin" bash "$here/env/setup.sh" 2>&1
}

# happy path
t="$(mktemp -d)"; mk "$t" 0
if out="$(run_setup "$t")"; then ok "setup exits 0 when docker is available"; else bad "setup exits 0 when docker is available"; echo "$out"; fi
ref="$(tr -d '[:space:]' < "$here/env/DAYLIGHT_REF")"
check "clones factory into HOME/daylight" grep -qF "git clone https://github.com/cwijayasundara/daylight-factory.git $t/home/daylight" "$t/log"
check "checks out pinned SHA" grep -q "checkout.*$ref" "$t/log"
check "runs npm ci in plugin/" grep -q '^npm --prefix .*/daylight/plugin ci' "$t/log"
check "downloads node 24" grep -q '^curl .*nodejs.org/dist/latest-v24' "$t/log"
check "bashrc prepends .node24/bin" grep -qF '.node24/bin' "$t/home/.bashrc"
check "checks docker info" grep -q '^docker info' "$t/log"
run_setup "$t" >/dev/null || bad "second run exits 0"
if [ "$(grep -cF '.node24/bin' "$t/home/.bashrc")" = 1 ]; then ok "bashrc line not duplicated"; else bad "bashrc line not duplicated"; fi

check "no checksum mismatch on the happy path" bash -c "! grep -q 'checksum mismatch' <<<'$out'"

# checksum mismatch: nothing is unpacked, setup fails
t3="$(mktemp -d)"; mk "$t3" 0 1111111111111111111111111111111111111111111111111111111111111111
if out="$(run_setup "$t3")"; then bad "setup fails on a checksum mismatch"; else
  ok "setup fails on a checksum mismatch"
  check "prints checksum mismatch" grep -q 'checksum mismatch for node-v24.1.0-linux-' <<<"$out"
fi
if grep -q '^tar ' "$t3/log"; then bad "no tar on checksum mismatch"; else ok "no tar on checksum mismatch"; fi
if grep -q '^npm ' "$t3/log"; then bad "no npm ci on checksum mismatch"; else ok "no npm ci on checksum mismatch"; fi

# docker failure
t2="$(mktemp -d)"; mk "$t2" 1
if out="$(run_setup "$t2")"; then bad "setup fails without docker"; else
  ok "setup fails without docker"
  check "prints docker is not available" grep -q 'docker is not available' <<<"$out"
fi
if grep -q '^npm ' "$t2/log"; then bad "no npm ci without docker"; else ok "no npm ci without docker"; fi

exit $fail
