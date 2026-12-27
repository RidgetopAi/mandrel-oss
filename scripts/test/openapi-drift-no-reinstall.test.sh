#!/usr/bin/env bash
# =============================================================================
# openapi-drift-no-reinstall.test.sh — the drift test must never reinstall in place
# -----------------------------------------------------------------------------
# scripts/test/openapi-artifact-drift.test.sh used to reinstall dependencies when its
# toolchain did not resolve, assuming a single-use checkout. Under scripts/oss-gate.sh
# that directory is the gate's own working tree: an interrupted reinstall left
# the tree's node_modules half-empty and the next stage failed with `tsc: not found`.
#
# WHAT THIS ASSERTS
#   1. the drift test source contains no install invocation (static check);
#   2. in a COPY of the repo with the TypeScript compiler removed from every
#      node_modules directory (the root workspace install hoists it to the repo root's),
#      the drift test exits 2 (could-not-measure), names the missing tool, and leaves
#      the copy's node_modules listing identical — every node_modules directory in the
#      copy, re-found after the run, so one a reinstall creates is a change too.
#
# Exit: 0 all assertions pass · 1 an assertion failed · 2 could not measure.
# =============================================================================
set -uo pipefail

REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
DRIFT_REL="scripts/test/openapi-artifact-drift.test.sh"
MISSING_TOOL_PKG="${OPENAPI_NO_REINSTALL_REMOVED_PKG:-typescript}"
EXPECT_RC=2
# The drift test resolves the compiler from here (its preflight); so does this test.
RESOLVE_REL="mandrel-command/backend"

PASS=0; FAIL=0
pass() { PASS=$((PASS+1)); printf '  [PASS] %s\n' "$*"; }
fail() { FAIL=$((FAIL+1)); printf '  [FAIL] %s\n' "$*"; }
die()  { printf 'COULD NOT MEASURE: %s\n' "$*" >&2; exit 2; }

# resolves <dir> <pkg> — does Node resolve <pkg> from <dir>, as the drift test's preflight asks?
resolves() { ( cd "$1" && node -e 'require.resolve(process.argv[1] + "/package.json")' "$2" ) >/dev/null 2>&1; }
# nm_dirs <root> — every node_modules directory under <root> (outermost only, .git skipped),
# repo-relative. Derived from the tree, never listed by hand: the layout moved once already.
nm_dirs() { ( cd "$1" && find . -path ./.git -prune -o -type d -name node_modules -prune -print | sed 's#^\./##' | LC_ALL=C sort ); }

command -v node >/dev/null 2>&1 || die "node not on PATH"
resolves "$REPO_DIR/$RESOLVE_REL" "$MISSING_TOOL_PKG" \
  || die "$MISSING_TOOL_PKG does not resolve from $RESOLVE_REL — install the deps first (npm ci at the repo root; this test needs a populated tree to copy)"
mapfile -t NM_DIRS < <(nm_dirs "$REPO_DIR")
[[ ${#NM_DIRS[@]} -gt 0 ]] || die "no node_modules directory in $REPO_DIR"

TMP="$(mktemp -d "${TMPDIR:-/tmp}/openapi-no-reinstall-XXXXXX")" || die "mktemp failed"
trap 'rm -rf "$TMP"' EXIT
COPY="$TMP/repo"

echo "== 1. the drift test contains no install invocation =="
if grep -En '(^|[^[:alnum:]_`-])npm[[:space:]]+(ci|install|i)([[:space:]]|$)' "$REPO_DIR/$DRIFT_REL" \
     | grep -Ev '^[0-9]+:[[:space:]]*#' >/dev/null; then
  fail "$DRIFT_REL invokes npm ci/install"
else
  pass "$DRIFT_REL has no npm ci/install invocation"
fi

echo "== 2. copy the repo, remove the compiler, run the drift test there =="
mkdir -p "$COPY"
# Everything except .git is a real copy; every node_modules is copied on its own below
# (reflinked where the filesystem allows).
( cd "$REPO_DIR" && tar --exclude=./.git --exclude=node_modules -cf - . ) \
  | ( cd "$COPY" && tar -xf - ) || die "repo copy failed"
for d in "${NM_DIRS[@]}"; do
  mkdir -p "$COPY/$(dirname "$d")"
  cp -a --reflink=auto "$REPO_DIR/$d" "$COPY/$d" 2>/dev/null || die "copy of $d failed"
done

# Node resolves upward, so the compiler must go from EVERY node_modules in the copy, not only
# the one it is hoisted to; then prove with Node's own resolver that it no longer resolves.
for d in "${NM_DIRS[@]}"; do
  rm -rf "${COPY:?}/$d/$MISSING_TOOL_PKG" "$COPY/$d/.bin/tsc" "$COPY/$d/.bin/tsserver"
done
! resolves "$COPY/$RESOLVE_REL" "$MISSING_TOOL_PKG" \
  || die "$MISSING_TOOL_PKG still resolves from the copy's $RESOLVE_REL after removing it from ${#NM_DIRS[@]} node_modules dir(s) — a node_modules outside the copy?"

list() {
  local d
  while IFS= read -r d; do
    ( cd "$COPY/$d" && find . -mindepth 1 -maxdepth 2 -printf "$d/%P %y\n" )
  done < <(nm_dirs "$COPY") | LC_ALL=C sort
}
list >"$TMP/before.txt"

OUT="$TMP/out.txt"
bash "$COPY/$DRIFT_REL" >"$OUT" 2>&1
RC=$?
list >"$TMP/after.txt"

if [[ "$RC" -eq "$EXPECT_RC" ]]; then pass "exit code is $EXPECT_RC (could-not-measure)"
else fail "exit code is $RC, expected $EXPECT_RC"; tail -15 "$OUT" | sed 's/^/      /'; fi

if grep -q "COULD NOT MEASURE:.*'$MISSING_TOOL_PKG'" "$OUT"; then pass "output names the missing tool '$MISSING_TOOL_PKG'"
else fail "output does not name '$MISSING_TOOL_PKG'"; tail -15 "$OUT" | sed 's/^/      /'; fi

if cmp -s "$TMP/before.txt" "$TMP/after.txt"; then
  pass "node_modules listing identical before and after (${#NM_DIRS[@]} dir(s), $(wc -l <"$TMP/after.txt") entries)"
else
  fail "node_modules listing CHANGED (the test reinstalled in place):"; diff "$TMP/before.txt" "$TMP/after.txt" | head -10 | sed 's/^/      /'
fi

echo; echo "passed=$PASS failed=$FAIL"
[[ "$FAIL" -eq 0 ]]
