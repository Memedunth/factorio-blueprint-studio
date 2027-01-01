#!/usr/bin/env bash
# Prints `true` when nothing but documents differs between two commits: `docs/` and the Markdown files in the root.
# The same paths as `paths-ignore` in workflows/ci.yml. Any doubt is an error or `false`, so the checks run.
set -euo pipefail

status=0
git diff --quiet --no-renames "$1" "$2" -- . ':(exclude,top)docs/**' ':(exclude,top,glob)*.md' || status=$?
case $status in
  0) echo true ;;
  1) echo false ;;
  *) exit "$status" ;;
esac
