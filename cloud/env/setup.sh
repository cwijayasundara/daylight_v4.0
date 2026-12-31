#!/usr/bin/env bash
# Cloud environment setup: docker check, Node 24, pinned Daylight factory checkout.
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
repo_url="https://github.com/cwijayasundara/daylight-factory.git"
ref="$(tr -d '[:space:]' < "$here/DAYLIGHT_REF")"
dest="$HOME/daylight"
node_dir="$HOME/.node24"

if ! docker info >/dev/null 2>&1; then
  echo "docker is not available" >&2
  exit 1
fi

# Node 24 (user-local)
if [ ! -x "$node_dir/bin/node" ]; then
  case "$(uname -m)" in
    aarch64|arm64) arch=arm64 ;;
    *) arch=x64 ;;
  esac
  base="https://nodejs.org/dist/latest-v24.x"
  sums="$(curl -fsSL "$base/SHASUMS256.txt")"
  line="$(grep -E "^[0-9a-f]{64}  node-v24[^ ]*-linux-$arch\.tar\.xz$" <<<"$sums" | head -1 || true)"
  name="${line##* }" want="${line%% *}"
  [ -n "$line" ] || { echo "could not resolve a Node 24 download" >&2; exit 1; }
  tmp="$(mktemp -d)"
  curl -fsSL -o "$tmp/$name" "$base/$name"
  if command -v sha256sum >/dev/null 2>&1; then got="$(sha256sum "$tmp/$name")"; else got="$(shasum -a 256 "$tmp/$name")"; fi
  if [ "${got%% *}" != "$want" ]; then
    echo "checksum mismatch for $name (expected $want, got ${got%% *}); not installing" >&2
    rm -rf "$tmp"
    exit 1
  fi
  mkdir -p "$node_dir"
  tar -xJf "$tmp/$name" -C "$node_dir" --strip-components=1
  rm -rf "$tmp"
fi
export PATH="$node_dir/bin:$PATH"
# shellcheck disable=SC2016 # written literally so it expands in the user's shell
line='export PATH="$HOME/.node24/bin:$PATH"'
grep -qxF "$line" "$HOME/.bashrc" 2>/dev/null || echo "$line" >> "$HOME/.bashrc"

# Factory checkout at the pinned commit
if [ ! -d "$dest/.git" ]; then
  git clone "$repo_url" "$dest"
fi
git -C "$dest" fetch origin "$ref" 2>/dev/null || true
git -C "$dest" checkout "$ref"
npm --prefix "$dest/plugin" ci
echo "daylight ready at $dest ($ref)"
