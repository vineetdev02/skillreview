#!/usr/bin/env bash
# Clones every repository in corpus.tsv and known-bad.tsv at its pinned commit, into
# test/corpus/.cache/<owner>__<repo>. Nothing from them ever runs: no hooks, no submodules,
# no LFS smudge, no file:// transport. Re-running skips what is already there.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
cache="$here/.cache"
mkdir -p "$cache"
export GIT_LFS_SKIP_SMUDGE=1 GIT_TERMINAL_PROMPT=0
safe=(-c core.hooksPath=/dev/null -c protocol.file.allow=never -c submodule.recurse=false -c core.fsmonitor=false)

{
  grep -v '^#' "$here/corpus.tsv"
  grep -v '^#' "$here/known-bad.tsv" | sed 's/^/known-bad\t/'
} | while IFS=$'\t' read -r tier repo sha _; do
  [ -n "${repo:-}" ] || continue
  dir="$cache/${repo/\//__}"
  if [ -f "$dir/.git/fetched-$sha" ]; then continue; fi
  rm -rf "$dir" && mkdir -p "$dir"
  git "${safe[@]}" -C "$dir" init -q
  if git "${safe[@]}" -C "$dir" fetch -q --depth 1 "https://github.com/$repo.git" "$sha" \
     && git "${safe[@]}" -C "$dir" -c advice.detachedHead=false checkout -q FETCH_HEAD; then
    touch "$dir/.git/fetched-$sha"
    printf '%-9s %-50s %s\n' "$tier" "$repo" "$(du -sh "$dir" | cut -f1)"
  else
    printf '%-9s %-50s FAILED\n' "$tier" "$repo"
  fi
done
