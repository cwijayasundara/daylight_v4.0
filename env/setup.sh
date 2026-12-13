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
  name="$(curl -fsSL "$base/SHASUMS256.txt" | grep -o "node-v24[^ ]*-linux-$arch\.tar\.xz" | head -1)"
  [ -n "$name" ] || { echo "could not resolve a Node 24 download" >&2; exit 1; }
  tmp="$(mktemp -d)"
  curl -fsSL -o "$tmp/$name" "$base/$name"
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
