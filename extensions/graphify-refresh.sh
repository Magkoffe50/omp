#!/bin/bash
# Brings graphify code graphs up to HEAD. Local, no LLM.
#
#   graphify-refresh.sh <repo>...   these repositories
#   graphify-refresh.sh             every repository in ~/frontend
#
# `graphify-out/.checked-commit` holds "<commit> clean|dirty": the HEAD the graph was checked
# against and whether the tree had uncommitted changes, which graphify indexes too. A dirty graph
# is stale once the tree is clean again. "pending" means a refresh started and did not finish.
# graphify's own `built_at_commit` is used only when there is no mark for HEAD: it stays old when a
# commit changes no code links.
export PYTHONHASHSEED=0

head_of() { git -C "$1" rev-parse HEAD 2>/dev/null; }
tree_of() { [ -z "$(git -C "$1" status --porcelain -- . ':!graphify-out' 2>/dev/null | head -1)" ] && echo clean || echo dirty; }

is_current() {
  local repo=$1 head=$2 out=$1/graphify-out commit tree
  [ -f "$out/graph.json" ] || return 1
  read -r commit tree 2>/dev/null <"$out/.checked-commit"
  [ "$commit" != pending ] || return 1
  if [ "$commit" = "$head" ]; then
    [ "$tree" = clean ] || [ "$(tree_of "$repo")" = dirty ]
  else
    [ "$(tail -c 400 "$out/graph.json" | sed -nE 's/.*"built_at_commit": *"([0-9a-f]{40})".*/\1/p')" = "$head" ]
  fi
}

refresh() {
  local repo=$1 name out head tree
  name=$(basename "$repo")
  out=$repo/graphify-out
  head=$(head_of "$repo") || { echo "  -- $name: нет коммитов, пропуск"; return 0; }
  if is_current "$repo" "$head"; then
    echo "  $name: свежий"
    return 0
  fi
  # Repeated while HEAD moves during the run: such a graph mixes two commits.
  for _ in 1 2 3; do
    head=$(head_of "$repo")
    tree=$(tree_of "$repo")
    if [ -f "$out/graph.json" ]; then
      echo pending >"$out/.checked-commit"
      (cd "$repo" && graphify update .) >/dev/null 2>&1
    else
      (cd "$repo" && graphify extract . --code-only) >/dev/null 2>&1
    fi || { echo "  ! $name: не удалось"; return 1; }
    if [ "$(head_of "$repo")" = "$head" ]; then
      # An edit made during the run may be in the graph.
      [ "$(tree_of "$repo")" = clean ] || tree=dirty
      echo "$head $tree" >"$out/.checked-commit"
      echo "  $name: обновлён"
      return 0
    fi
  done
  echo "  ! $name: HEAD меняется во время сборки"
  return 1
}

[ $# -gt 0 ] || set -- "$HOME"/frontend/*/
status=0
for repo in "$@"; do
  repo=${repo%/}
  [ -e "$repo/.git" ] || continue
  refresh "$repo" || status=1
done
exit $status
