#!/usr/bin/env bash
# Vendors pstack (https://github.com/cursor/plugins/tree/main/pstack) into
# this repo so every agent harness finds the same skills:
#
#   .agents/skills, docs, agents, README.md, LICENSE   the pstack tree
#   .claude/skills, docs, agents, README.md            symlinks into .agents
#
# Codex, OpenCode, Gemini CLI, Pi and Cursor read .agents/skills. Claude Code
# reads only .claude/skills, and resolves a skill's relative links (such as
# ../../docs/harness/claude-code.md) from there, hence the other symlinks.
#
# The tree is upstream's generated Claude Code copy (harness/pstack/claude-code):
# the plain skills plus one line pointing Claude Code at its adapter.
#
# Usage: scripts/sync-pstack.sh [git ref of cursor/plugins, default main]
set -euo pipefail

ref="${1:-main}"
root="$(git rev-parse --show-toplevel)"
agents="$root/.agents"
manifest="$agents/pstack.lock"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT

if command -v gh >/dev/null 2>&1; then
  sha="$(gh api "repos/cursor/plugins/commits/$ref" -q .sha)"
  gh api "repos/cursor/plugins/tarball/$sha" >"$tmp/plugins.tgz"
else
  sha="$(curl -fsSL -H 'Accept: application/vnd.github.sha' "https://api.github.com/repos/cursor/plugins/commits/$ref")"
  curl -fsSL "https://codeload.github.com/cursor/plugins/tar.gz/$sha" >"$tmp/plugins.tgz"
fi
mkdir "$tmp/src"
tar -xzf "$tmp/plugins.tgz" -C "$tmp/src" --strip-components=1
src="$tmp/src/harness/pstack/claude-code"
[ -f "$src/plugin.json" ] || { echo "no pstack Claude Code tree at $ref" >&2; exit 1; }

# Remove what the last sync installed, leaving the repo's own skills alone.
if [ -f "$manifest" ]; then
  grep '^skill ' "$manifest" | cut -d' ' -f2 | while read -r name; do
    rm -rf "${agents:?}/skills/$name"
  done
fi
rm -rf "$agents/docs" "$agents/agents" "$agents/README.md" "$agents/LICENSE"

mkdir -p "$agents/skills"
cp -R "$src/skills/." "$agents/skills/"
cp -R "$src/docs" "$src/agents" "$src/README.md" "$src/LICENSE" "$agents/"

version="$(sed -n 's/.*"version": *"\([^"]*\)".*/\1/p' "$src/plugin.json")"
{
  echo "# Written by scripts/sync-pstack.sh. Do not edit."
  echo "source https://github.com/cursor/plugins/tree/$sha/harness/pstack/claude-code"
  echo "version $version"
  for dir in "$src"/skills/*/; do echo "skill $(basename "$dir")"; done
} >"$manifest"

mkdir -p "$root/.claude"
for link in skills docs agents README.md; do
  target="$root/.claude/$link"
  if [ -e "$target" ] && [ ! -L "$target" ]; then
    echo "$target exists and is not a symlink; move it into .agents/ first" >&2
    exit 1
  fi
  ln -sfn "../.agents/$link" "$target"
done

echo "pstack $version ($sha) synced into .agents/ and linked from .claude/"
