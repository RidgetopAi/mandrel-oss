#!/usr/bin/env bash
# =============================================================================
# release.sh — version bump + tag for mandrel, in lockstep, safely
# =============================================================================
# WHY THIS EXISTS
#   Mandrel's runtime version is customer-visible (a connecting agent reads it in
#   the MCP `initialize` handshake) and is derived from ONE source:
#   mcp-server/package.json's `version` (see mcp-server/src/version.ts). For that
#   to stay honest, the FOUR package.json files (root, mcp-server,
#   mandrel-command/backend, mandrel-command/frontend) must move TOGETHER, in a
#   single `chore(release): vX.Y.Z` commit, with a matching annotated `vX.Y.Z`
#   tag. Doing that by hand is exactly how versions drift. This script makes the
#   release act ONE atomic, idempotent, reviewable operation.
#
# WHAT IT DOES
#   release.sh <new-version|major|minor|patch> [--message "..."] [--yes]
#     1. Asserts a CLEAN git working tree (no uncommitted/staged changes).
#     2. Resolves the new version (explicit X.Y.Z, or bump major/minor/patch off
#        the current root package.json version) and asserts NEW > CURRENT.
#     3. Asserts all four package.json AND package-lock.json (top-level `version`,
#        and the `packages[""]` + `packages[<dir>]` entries for the four) currently
#        AGREE (refuse to release from an already-drifted state — fix it first).
#     4. Bumps all four package.json `version` fields, and those lock fields, in lockstep.
#     5. Creates a `chore(release): vX.Y.Z — <message>` commit of exactly those
#        files (the four package.json plus package-lock.json).
#     6. Creates an annotated tag `vX.Y.Z`.
#
# SAFETY MODEL
#   * DRY-RUN BY DEFAULT: prints the full plan and mutates NOTHING unless --yes.
#   * Idempotent guards: refuses if the tag already exists, if the tree is dirty,
#     if the four files disagree, or if NEW is not strictly greater than CURRENT.
#   * It does NOT push. Pushing the commit + tag (the public release act) is a
#     deliberate, separate human step.
#
# RELEASING THE SHA A RELEASE CANDIDATE MEASURED  (--on / --merge-back)
#   A release candidate (RC) gates ONE exact sha and its clean-gate receipt covers only
#   that commit, or its single child whose delta is version lines only
#   (the clean-gate receipt's reason=release-delta). If main moved on after the RC sha,
#   a bump committed on main's tip has a parent the receipt does not name, and a GREEN RC
#   is thrown away (2026-12-23). So:
#     release.sh <version|bump> --on <sha> [--message ".."] [--yes]
#       creates the `chore(release)` commit with <sha> as its ONLY parent, on a NEW local
#       branch release/vX.Y.Z, plus the annotated tag vX.Y.Z on that commit. The checkout
#       (its branch, HEAD, index, working tree) is never touched: the bump is made in a
#       throwaway detached worktree. <sha> must be a full 40-hex commit that is an ancestor
#       of the remote main tip (after a fresh fetch); the four package.json and the lock
#       must agree at <sha>; the tag and the branch must be free. Any refusal writes nothing.
#     release.sh --merge-back vX.Y.Z [--dry-run]
#       run on main: merges release/vX.Y.Z into main so main carries the bump. Works in a
#       fresh clone: with no local release/vX.Y.Z it merges the pushed remote-tracking ref
#       (no local branch is created); if both exist and differ it refuses. Refuses
#       unless the release branch is exactly one commit, on a parent that is an ancestor of
#       main, that is the tag commit and changes only the version lines this script owns
#       (the receipt's own release-delta test), and unless the merge itself touches only
#       those files. A refusal leaves main exactly as it was.
#   Neither pushes. Publish with: git push origin release/vX.Y.Z vX.Y.Z
#   (the fleet deploy then ships it with PROD_REF=vX.Y.Z), then --merge-back and push main.
#
# USAGE
#   bash scripts/release.sh minor                       # dry-run: 0.3.0 -> 0.4.0
#   bash scripts/release.sh 0.4.0 --message "..." --yes # actually bump + tag
#   bash scripts/release.sh patch --on <40-hex sha> --yes   # bump + tag ON that sha
#   bash scripts/release.sh --merge-back v0.4.1             # bring the bump back to main
# =============================================================================
set -euo pipefail

REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$REPO_DIR"

RED=$'\033[31m'; GRN=$'\033[32m'; YLW=$'\033[33m'; BLD=$'\033[1m'; RST=$'\033[0m'
die() { echo "${RED}ERROR: $*${RST}" >&2; exit 1; }

# The branch a release MUST be cut from. Config-overridable (e.g. for a hotfix
# branch) but defaults to main. See assert_expected_branch below.
EXPECTED_BRANCH="${EXPECTED_BRANCH:-main}"

# Refuse to release off a stray branch. Near-miss 2026-06-20: subagents share ONE
# working tree, so a leftover feature checkout made `release.sh 0.5.9` commit+tag
# on the un-Inspected branch. Runs BEFORE any mutation (and before the dry-run
# plan), so a wrong-branch invocation aborts up front with an actionable message.
assert_expected_branch() {
  local cur
  cur="$(git rev-parse --abbrev-ref HEAD 2>/dev/null || echo '')"
  if [[ -z "$cur" || "$cur" == "HEAD" ]]; then
    die "cannot determine git branch (detached HEAD or not a repo). Releases must be cut from '$EXPECTED_BRANCH'. Run: git checkout $EXPECTED_BRANCH"
  fi
  if [[ "$cur" != "$EXPECTED_BRANCH" ]]; then
    die "on branch '$cur' but releases must be cut from '$EXPECTED_BRANCH'. The working tree may carry a subagent's leftover checkout. Run: git checkout $EXPECTED_BRANCH   (or set EXPECTED_BRANCH=$cur if this is intentional)."
  fi
  echo "${GRN}✓ on expected release branch '$cur'${RST}"
}

# The package.json that MUST move in lockstep — defined ONCE in build-config.sh as
# RELEASE_VERSION_FILES and shared with scripts/lib/release-tag-gate.sh, which
# refuses to DEPLOY a ref whose tag and manifests disagree. This list used to live
# here privately while the deploy gate carried none; that is how v0.48.0-v0.51.1
# were hand-cut outside this script and shipped advertising a stale version
# (2026-08-30). Two lists of "the files a release bumps" WILL drift.
# shellcheck source=/dev/null
source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/lib/build-config.sh"
mapfile -t PKGS <<< "$RELEASE_VERSION_FILES"
[[ ${#PKGS[@]} -ge 1 && -n "${PKGS[0]}" ]] || die "RELEASE_VERSION_FILES is empty — refusing to cut a release that bumps nothing"

# The lockfile records the version of the root and of each workspace; `npm ci` / npm
# tooling read it, and it drifted (0.83.11 vs 0.83.14) because only the package.json files
# were bumped. Root is `packages[""]`; a workspace dir D is `packages[D]`.
LOCK_FILE="${RELEASE_LOCK_FILE:-package-lock.json}"

# lock_versions — print "<label> <version>" per lock field the release owns.
lock_versions() {
  node -e '
    const l = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
    const out = [["lock:version", l.version]];
    for (const f of process.argv.slice(2)) {
      const k = f === "package.json" ? "" : f.replace(/\/package\.json$/, "");
      const e = (l.packages || {})[k];
      out.push(["lock:packages[" + k + "]", e === undefined ? "<missing>" : e.version]);
    }
    for (const [a, b] of out) console.log(a + " " + String(b));
  ' "$LOCK_FILE" "${PKGS[@]}"
}

read_version() { # read_version <package.json path>
  node -e 'process.stdout.write(String(require("./"+process.argv[1]).version||""))' "$1"
}

# --- Args --------------------------------------------------------------------
USAGE_MSG="usage: release.sh <new-version|major|minor|patch> [--on <sha>] [--message \"...\"] [--yes]   |   release.sh --merge-back vX.Y.Z [--dry-run]"
[[ $# -ge 1 ]] || die "$USAGE_MSG"
MODE="release"
MB_TAG=""
if [[ "$1" == "--merge-back" ]]; then
  MODE="merge-back"; MB_TAG="${2:-}"
  [[ -n "$MB_TAG" ]] || die "--merge-back needs a release tag (vX.Y.Z). $USAGE_MSG"
  shift 2
  BUMP_ARG=""
else
  BUMP_ARG="$1"; shift
fi
APPLY=0
DRY=0
MESSAGE=""
ON_SHA=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    --yes) APPLY=1; shift ;;
    --dry-run) DRY=1; shift ;;
    --message) MESSAGE="${2:-}"; shift 2 ;;
    --message=*) MESSAGE="${1#--message=}"; shift ;;
    --on) ON_SHA="${2:-}"; [[ -n "$ON_SHA" ]] || die "--on needs a sha"; shift 2 ;;
    --on=*) ON_SHA="${1#--on=}"; [[ -n "$ON_SHA" ]] || die "--on needs a sha"; shift ;;
    *) die "unknown argument: $1" ;;
  esac
done
if [[ "$MODE" == "merge-back" ]]; then
  [[ -z "$ON_SHA" ]] || die "--on and --merge-back are different operations"
  [[ "$MB_TAG" =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ ]] || die "--merge-back tag '$MB_TAG' is not vX.Y.Z"
fi
# --on is validated BEFORE anything is read or written. A full lowercase 40-hex only: a
# short sha or a ref name is ambiguous about WHICH commit the receipt measured.
if [[ -n "$ON_SHA" ]]; then
  [[ "$ON_SHA" =~ ^[0-9a-f]{40}$ ]] || die "--on '$ON_SHA' is not a full 40-hex commit sha"
fi

# --- Branch guard (runs FIRST, before any read/plan/mutation) ----------------
assert_expected_branch

# The remote the release sha must be reachable from; the same names the fleet deploy uses.
GIT_REMOTE="${GIT_REMOTE:-origin}"
# The release branch a --on release lives on (and --merge-back merges).
RELEASE_BRANCH_PREFIX="${RELEASE_BRANCH_PREFIX:-release/}"
# Files a release owns: the version manifests plus the lock.
OWNED_FILES=("${PKGS[@]}" "$LOCK_FILE")

# --- --merge-back vX.Y.Z -----------------------------------------------------
# Runs on main. Everything is verified BEFORE main moves; the merge is made with
# --no-commit so the exact change set can be inspected, and is aborted (main restored)
# on any surprise.
if [[ "$MODE" == "merge-back" ]]; then
  RB="${RELEASE_BRANCH_PREFIX}${MB_TAG}"
  ver="${MB_TAG#v}"
  [[ -z "$(git status --porcelain)" ]] || die "working tree is dirty — commit/stash first. Nothing changed."
  git rev-parse -q --verify "refs/tags/$MB_TAG" >/dev/null || die "tag $MB_TAG does not exist. Nothing changed."
  # The release branch is the local branch when there is one, else the remote-tracking ref a
  # fresh clone has (it never has a local release/ branch). No local branch is ever created.
  # If both exist they must agree: two different release tips is an ambiguity, not a choice.
  rb_local_ref="refs/heads/$RB"; rb_remote_ref="refs/remotes/${GIT_REMOTE}/$RB"
  rb_local="$(git rev-parse -q --verify "${rb_local_ref}^{commit}" || true)"
  rb_remote="$(git rev-parse -q --verify "${rb_remote_ref}^{commit}" || true)"
  [[ -n "$rb_local" || -n "$rb_remote" ]] || die "release branch $RB does not exist: neither $rb_local_ref nor $rb_remote_ref. Fetch it ('git fetch $GIT_REMOTE $RB') if it was pushed. Nothing changed."
  if [[ -n "$rb_local" && -n "$rb_remote" && "$rb_local" != "$rb_remote" ]]; then
    die "$rb_local_ref (${rb_local}) and $rb_remote_ref (${rb_remote}) point at different commits — refusing to guess which is the release. Nothing changed."
  fi
  tag_commit="$(git rev-parse "$MB_TAG^{commit}")"
  rb_tip="${rb_local:-$rb_remote}"
  [[ "$tag_commit" == "$rb_tip" ]] || die "tag $MB_TAG (${tag_commit:0:12}) is not the tip of $RB (${rb_tip:0:12}) — the release branch carries more than the release commit. Nothing changed."
  base="$(git rev-parse "$rb_tip^" 2>/dev/null)" || die "$RB tip has no parent. Nothing changed."
  [[ "$(git rev-list --parents -n 1 "$rb_tip" | wc -w)" -eq 2 ]] || die "$RB tip is not a single-parent commit. Nothing changed."
  git merge-base --is-ancestor "$base" HEAD || die "the release base ${base:0:12} is not an ancestor of $(git rev-parse --abbrev-ref HEAD) — merging $RB would carry commits that are not main's. Nothing changed."
  # The ONE definition of "only the version lines a release owns" is the receipt's
  # release-delta test; reusing it means merge-back and the receipt cannot disagree.
  # shellcheck source=/dev/null
  rd_lib="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/lib/gate-receipt.sh"
  [[ -f "$rd_lib" ]] || die "the release-delta check library is not present in this tree; --merge-back needs it. Nothing changed."
  source "$rd_lib"
  delta="$(RELEASE_LOCK_FILE="$LOCK_FILE" _gate_receipt_delta_check "$REPO_DIR" "$base" "$rb_tip")"
  [[ "$delta" == "ok" ]] || die "$RB changes more than release.sh's version lines (release-delta check: $delta). Refusing to merge it. Nothing changed."
  # main must still be at the version the release bumped FROM, else the bump is not ours.
  want_old="$(git show "$base:package.json" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>process.stdout.write(String(JSON.parse(s).version)))')"
  [[ "$(read_version package.json)" == "$want_old" ]] || die "main's package.json is at $(read_version package.json), not $want_old that $RB bumped from. Nothing changed."
  echo "${BLD}===== release.sh --merge-back $MB_TAG =====${RST}"
  echo "release branch  : $RB (${rb_tip:0:12}) on base ${base:0:12}; main is $(git rev-list --count "$base"..HEAD) commit(s) ahead"
  echo "bump            : $want_old -> $ver"
  if [[ "$DRY" -eq 1 ]]; then
    echo "${YLW}DRY-RUN — no changes made. Re-run without --dry-run to merge.${RST}"
    exit 0
  fi
  pre="$(git rev-parse HEAD)"
  if ! git merge --no-ff --no-commit "$rb_tip" >/dev/null 2>&1; then
    git merge --abort >/dev/null 2>&1 || git reset -q --hard "$pre"
    die "merging $RB into main conflicts. Main restored to ${pre:0:12}."
  fi
  bad_files="$(git diff --cached --name-only "$pre" | grep -vxF -f <(printf '%s\n' "${OWNED_FILES[@]}") || true)"
  if [[ -n "$bad_files" ]]; then
    git merge --abort >/dev/null 2>&1 || git reset -q --hard "$pre"
    die "the merge would change files release.sh does not own: $(echo $bad_files). Main restored to ${pre:0:12}."
  fi
  if [[ "$(read_version package.json)" != "$ver" ]]; then
    git merge --abort >/dev/null 2>&1 || git reset -q --hard "$pre"
    die "after the merge package.json is not at $ver. Main restored to ${pre:0:12}."
  fi
  git commit -q -m "Merge $RB: carry the $MB_TAG version bump back to ${EXPECTED_BRANCH}"
  echo "${GRN}Done.${RST} ${EXPECTED_BRANCH} now carries $MB_TAG (${tag_commit:0:12}). Not pushed."
  exit 0
fi

# --- --on <sha>: do ALL the work in a throwaway detached worktree at <sha> ----
# The checkout is never touched (branch, HEAD, index, tree). Every refusal below leaves no
# commit, branch or tag; the worktree is removed on exit.
ON_WT=""
on_cleanup() {
  [[ -n "$ON_WT" ]] || return 0
  git -C "$REPO_DIR" worktree remove --force "$ON_WT" >/dev/null 2>&1 || rm -rf "$ON_WT"
  git -C "$REPO_DIR" worktree prune >/dev/null 2>&1 || true
}
if [[ -n "$ON_SHA" ]]; then
  git cat-file -e "${ON_SHA}^{commit}" 2>/dev/null || die "--on $ON_SHA is not a commit in this repository. Nothing changed."
  git fetch --quiet "$GIT_REMOTE" "+refs/heads/${EXPECTED_BRANCH}:refs/remotes/${GIT_REMOTE}/${EXPECTED_BRANCH}" \
    || die "cannot fetch ${GIT_REMOTE}/${EXPECTED_BRANCH} — the ancestry of $ON_SHA cannot be measured. Nothing changed."
  remote_tip="$(git rev-parse --verify --quiet "refs/remotes/${GIT_REMOTE}/${EXPECTED_BRANCH}^{commit}")" \
    || die "cannot resolve ${GIT_REMOTE}/${EXPECTED_BRANCH}. Nothing changed."
  git merge-base --is-ancestor "$ON_SHA" "$remote_tip" \
    || die "--on ${ON_SHA:0:12} is not an ancestor of ${GIT_REMOTE}/${EXPECTED_BRANCH} (${remote_tip:0:12}) — only pushed, main-line code is released. Nothing changed."
  ON_WT="$(mktemp -d "${TMPDIR:-/tmp}/release-on-XXXXXX")"
  trap on_cleanup EXIT
  git worktree add -q --detach "$ON_WT" "$ON_SHA" >/dev/null 2>&1 || die "cannot check out $ON_SHA in a scratch worktree. Nothing changed."
  cd "$ON_WT"
  echo "${GRN}✓ --on ${ON_SHA:0:12} is an ancestor of ${GIT_REMOTE}/${EXPECTED_BRANCH} (${remote_tip:0:12}); releasing it in a scratch worktree${RST}"
fi

# --- Read current version (root is canonical) --------------------------------
CURRENT="$(read_version "package.json")"
[[ -n "$CURRENT" ]] || die "could not read current version from root package.json"
[[ "$CURRENT" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || die "current version '$CURRENT' is not X.Y.Z"

# --- Resolve target version --------------------------------------------------
IFS='.' read -r CMAJ CMIN CPAT <<<"$CURRENT"
case "$BUMP_ARG" in
  major) NEW="$((CMAJ + 1)).0.0" ;;
  minor) NEW="${CMAJ}.$((CMIN + 1)).0" ;;
  patch) NEW="${CMAJ}.${CMIN}.$((CPAT + 1))" ;;
  *)
    [[ "$BUMP_ARG" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] \
      || die "version '$BUMP_ARG' is not X.Y.Z (or one of: major|minor|patch)"
    NEW="$BUMP_ARG"
    ;;
esac
TAG="v${NEW}"

# --- Strict greater-than check (semver-ordered numeric compare) --------------
IFS='.' read -r NMAJ NMIN NPAT <<<"$NEW"
greater=0
if   (( NMAJ > CMAJ )); then greater=1
elif (( NMAJ == CMAJ && NMIN > CMIN )); then greater=1
elif (( NMAJ == CMAJ && NMIN == CMIN && NPAT > CPAT )); then greater=1
fi
[[ "$greater" -eq 1 ]] || die "new version $NEW is not strictly greater than current $CURRENT"

# --- Preflight assertions ----------------------------------------------------
echo "${BLD}===== release.sh plan =====${RST}"
echo "Current version : $CURRENT"
echo "New version     : ${GRN}$NEW${RST}   (tag: $TAG)"
echo "Message         : ${MESSAGE:-<none>}"
echo ""

PREFLIGHT_OK=1

# (a) clean tree
if [[ -n "$(git status --porcelain)" ]]; then
  echo "${RED}✗ working tree is DIRTY — commit/stash first (release must be atomic).${RST}"
  git status --short | sed 's/^/    /'
  PREFLIGHT_OK=0
else
  echo "${GRN}✓ working tree clean${RST}"
fi

# (b) tag must not already exist
if git rev-parse -q --verify "refs/tags/$TAG" >/dev/null 2>&1; then
  echo "${RED}✗ tag $TAG already exists${RST}"
  PREFLIGHT_OK=0
else
  echo "${GRN}✓ tag $TAG is free${RST}"
fi

# (c) all four package.json currently agree
if [[ -n "$ON_SHA" ]]; then
  if git -C "$REPO_DIR" rev-parse -q --verify "refs/heads/${RELEASE_BRANCH_PREFIX}${TAG}" >/dev/null 2>&1; then
    echo "${RED}✗ branch ${RELEASE_BRANCH_PREFIX}${TAG} already exists${RST}"
    PREFLIGHT_OK=0
  else
    echo "${GRN}✓ branch ${RELEASE_BRANCH_PREFIX}${TAG} is free${RST}"
  fi
fi
echo "Current package.json versions:"
AGREE=1
for p in "${PKGS[@]}"; do
  v="$(read_version "$p")"
  printf '    %-40s %s\n' "$p" "$v"
  [[ "$v" == "$CURRENT" ]] || AGREE=0
done
if [[ "$AGREE" -eq 1 ]]; then
  echo "${GRN}✓ all four package.json agree at $CURRENT${RST}"
else
  echo "${RED}✗ package.json versions DISAGREE — fix the drift before releasing.${RST}"
  PREFLIGHT_OK=0
fi

# (d) the lockfile agrees too
if [[ -f "$LOCK_FILE" ]]; then
  LOCK_AGREE=1
  while read -r label v; do
    printf '    %-40s %s\n' "$label" "$v"
    [[ "$v" == "$CURRENT" ]] || LOCK_AGREE=0
  done < <(lock_versions)
  if [[ "$LOCK_AGREE" -eq 1 ]]; then
    echo "${GRN}✓ $LOCK_FILE agrees at $CURRENT${RST}"
  else
    echo "${RED}✗ $LOCK_FILE versions DISAGREE with package.json ($CURRENT) — fix the drift before releasing.${RST}"
    PREFLIGHT_OK=0
  fi
else
  echo "${RED}✗ $LOCK_FILE not found${RST}"
  PREFLIGHT_OK=0
fi

echo ""
echo "Planned actions:"
echo "  1. set version -> $NEW in: ${PKGS[*]} and $LOCK_FILE"
[[ -z "$ON_SHA" ]] || echo "  1b. on new branch ${RELEASE_BRANCH_PREFIX}${TAG} at ${ON_SHA:0:12} (checkout untouched)"
echo "  2. git commit (only those files): chore(release): $TAG${MESSAGE:+ — $MESSAGE}"
echo "  3. git tag -a $TAG"
echo "  (does NOT push — pushing is a separate, deliberate step)"
echo ""

[[ "$PREFLIGHT_OK" -eq 1 ]] || die "preflight failed — see ✗ above. Nothing changed."

if [[ "$APPLY" -ne 1 ]]; then
  echo "${YLW}DRY-RUN — no changes made. Re-run with --yes to apply.${RST}"
  exit 0
fi

# --- Apply (idempotent, lockstep) -------------------------------------------
echo "${BLD}===== applying =====${RST}"
for p in "${PKGS[@]}"; do
  # Edit ONLY the top-level "version" field, preserving file formatting, via a
  # precise node rewrite that re-serializes from the parsed object's first
  # version occurrence. We keep 2-space indent + trailing newline (npm default).
  node -e '
    const fs = require("fs");
    const f = process.argv[1];
    const want = process.argv[2];
    const txt = fs.readFileSync(f, "utf8");
    // Replace only the FIRST top-level "version": "..." occurrence to avoid
    // touching any nested dependency version pins.
    const out = txt.replace(/("version"\s*:\s*")[^"]*(")/, `$1${want}$2`);
    if (out === txt) { console.error("no version field replaced in " + f); process.exit(1); }
    fs.writeFileSync(f, out);
  ' "$p" "$NEW"
  echo "  set $p -> $NEW"
done

# Lock: top-level version + packages[""] / packages[<dir>] for the same files. Refuse to
# write if re-serialising the untouched lock would not reproduce it byte-for-byte
# (never silently reformat a lockfile).
node -e '
  const fs = require("fs");
  const [f, want, ...files] = process.argv.slice(1);
  const txt = fs.readFileSync(f, "utf8");
  const l = JSON.parse(txt);
  if (JSON.stringify(l, null, 2) + "\n" !== txt) { console.error(f + " is not 2-space/LF-normalised; refusing to rewrite it"); process.exit(1); }
  l.version = want;
  for (const p of files) {
    const k = p === "package.json" ? "" : p.replace(/\/package\.json$/, "");
    if (!l.packages || !l.packages[k]) { console.error("no packages[" + JSON.stringify(k) + "] in " + f); process.exit(1); }
    l.packages[k].version = want;
  }
  fs.writeFileSync(f, JSON.stringify(l, null, 2) + "\n");
' "$LOCK_FILE" "$NEW" "${PKGS[@]}"
echo "  set $LOCK_FILE -> $NEW"

[[ -z "$ON_SHA" ]] || git switch -q -c "${RELEASE_BRANCH_PREFIX}${TAG}"
git add -- "${PKGS[@]}" "$LOCK_FILE"
COMMIT_MSG="chore(release): $TAG"
[[ -n "$MESSAGE" ]] && COMMIT_MSG="$COMMIT_MSG — $MESSAGE"
git commit -m "$COMMIT_MSG"
git tag -a "$TAG" -m "$COMMIT_MSG"

echo ""
echo "${GRN}Done.${RST} Created commit + annotated tag $TAG."
if [[ -n "$ON_SHA" ]]; then
  echo "Commit is on ${RELEASE_BRANCH_PREFIX}${TAG}, parent ${ON_SHA:0:12}; the checkout did not move. NOT pushed."
  echo "To publish:  git push ${GIT_REMOTE} ${RELEASE_BRANCH_PREFIX}${TAG} $TAG   then ship with PROD_REF=$TAG; afterwards: release.sh --merge-back $TAG"
  exit 0
fi
echo "Tag NOT pushed. To publish:  git push origin main && git push origin $TAG"
