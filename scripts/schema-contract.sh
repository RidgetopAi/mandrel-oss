#!/usr/bin/env bash
# =============================================================================
# schema-contract.sh — the schema-contract REFERENCE GENERATOR, and a standalone
#                      verifier (anti-drift)
# =============================================================================
# WHO ACTUALLY RUNS WHAT — read this before assuming. The name
# says "the CI gate" and that is NOT what CI runs. Nothing invokes this file
# during a gate:
#   * `regenerate` is THIS FILE'S REASON TO EXIST. It is the ONLY producer of
#     scripts/schema-reference.sql.txt — the committed artifact both gates diff
#     against — and it is the remedy named by the CI gate, by
#     .github/workflows/ci.yml, by the per-instance schema audit, by the reference
#     file's own header, and by ~20 migration headers. Deleting this script would
#     leave no way to update the contract it defines.
#   * `verify` is a standalone convenience you can run by hand. THE GATE IS
#     ELSEWHERE: the CI gate STAGE 0c performs the same comparison inline, and
#     .github/workflows/ci.yml has its own step. Deliberately, not by accident —
#     the CI gate reuses the disposable DB it already provisioned and migrated in Stage
#     0b, where this script provisions and migrates a second one from scratch.
#   * CAUTION: the fingerprint pipeline below and the CI gate STAGE 0c are
#     two copies of one rule that agree today. If you change the extraction here,
#     the reference you generate stops matching what the gate computes, and the
#     gate goes RED for a reason that has nothing to do with the migrations.
#     Change both together.
#
# Proves the committed migrations DETERMINISTICALLY reproduce the expected
# schema. Spins a throwaway Postgres DB, runs the REAL migrate.ts against it,
# extracts a canonical version-agnostic schema fingerprint, and compares it to
# the committed reference (scripts/schema-reference.sql.txt).
#
#   * verify    (default) — FAIL if the freshly-migrated schema differs from the
#                           committed reference; print the diff. Standalone: the
#                           gate CI runs is the CI gate STAGE 0c, not this.
#   * regenerate          — overwrite the committed reference from a fresh migrate
#                           (use this when a migration LEGITIMATELY changes schema).
#   * exec <cmd> [args…]  — (STAGE 0c3) provision + migrate the same
#                           disposable DB, then run <cmd> with DATABASE_NAME/USER/
#                           PASSWORD/HOST/PORT pointing at it, and tear it down.
#                           exit 0 = <cmd> passed, 1 = <cmd> failed (a measurement),
#                           2 = could not provision/migrate (never a <cmd> verdict).
#
# PRE-PROVISIONED MODE (SCHEMA_CONTRACT_PREPROVISIONED_DB=<name>): a lane with no
# superuser (no sudo -u postgres) is handed ONE empty, extension-equipped database
# of its own that is dropped when the lane exits. With this set, every mode skips
# role/db/extension creation and teardown, migrates THAT database as
# SCHEMA_CONTRACT_PREPROVISIONED_USER at _HOST (peer auth; optional _PASSWORD/_PORT —
# deliberately NOT DATABASE_*, which the clean gate scrubs as ambient product config), and
# leaves it for its owner to drop. Refused unless
# the name matches SCHEMA_CONTRACT_PREPROVISIONED_NAME_RE (a real DB is never named
# like a disposable one) — see the schema inventory settings — and
# refused (exit 2, naming the table count) if the DB already has a public table.
#
# This catches the class of bug where committed migrations no longer reproduce
# the real/expected schema (e.g. golden-image drift: sessions 31 cols in-app vs
# 42 in prod; phantom user_sessions references) — at the gate, not in prod.
#
# Disposable infra: ONE throwaway DB + role per run, ci_*-prefixed, dropped on
# EXIT (always). NEVER touches the real `mandrel` DB or any tenant DB.
#
# Usage:
#   bash scripts/schema-contract.sh            # verify by hand
#   bash scripts/schema-contract.sh verify
#   bash scripts/schema-contract.sh regenerate # update the committed reference
#
# EXIT CODES (an earlier task — a gate must be able to tell a defect from a box
# fact; Lesson class C2). This is a CONTRACT: a caller maps 2 to could-not-
# measure and NEVER to RED.
#   0  IN SYNC          the fresh migrate reproduces the committed reference.
#   1  DRIFT             a real diff exists between reference and fresh migrate
#                        — printed. This, and only this, is a schema defect.
#   2  COULD NOT MEASURE a prerequisite is missing/refused (sudo, psql, createdb
#                        absent or refusing; the migration itself failed; the
#                        committed reference is missing) — named on stderr. NO
#                        diff is printed, because none was computed.
# =============================================================================
set -euo pipefail

MODE="${1:-verify}"
[[ "$MODE" == "exec" ]] && shift

# --- Paths -------------------------------------------------------------------
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
MCP_DIR="$REPO_DIR/mcp-server"
EXT_SQL="$MCP_DIR/database/init/00-extensions.sql"
FINGERPRINT_SQL="$SCRIPT_DIR/schema-fingerprint.sql"
REFERENCE_FILE="$SCRIPT_DIR/schema-reference.sql.txt"
PGSUPER="sudo -u postgres"
PREPROV_DB="${SCHEMA_CONTRACT_PREPROVISIONED_DB:-}"
PREPROV_NAME_RE="${SCHEMA_CONTRACT_PREPROVISIONED_NAME_RE:-^(ci_|ra_lane_)[A-Za-z0-9_]+$}"

# --- Disposable DB identity (unique per run; mirrors the CI gate) ------------------
SFX="$$_$(date +%s)"
DBNAME="ci_schema_${SFX}"
DBUSER="ci_role_schema_${SFX}"
DBPASS="throwaway_$(date +%s%N | sha1sum | cut -c1-16)"
DBHOST="${CI_DB_HOST:-localhost}"
DBPORT="${CI_DB_PORT:-5432}"

# --- Pretty output -----------------------------------------------------------
RED=$'\033[31m'; GRN=$'\033[32m'; YLW=$'\033[33m'; BLD=$'\033[1m'; RST=$'\033[0m'
hdr() { printf '\n%s========== %s ==========%s\n' "$BLD" "$*" "$RST"; }

# cnm <message> — THE ONE EXIT for "I could not measure" (exit 2). Never used
# for a schema diff: a diff means the measurement SUCCEEDED and found drift,
# which is exit 1, printed by the verify branch below, not this function.
cnm() {
  echo "${RED}COULD-NOT-MEASURE: $*${RST}" >&2
  exit 2
}

# --- Pre-provisioned mode: adopt the lane's own database ---------------------
if [[ -n "$PREPROV_DB" ]]; then
  [[ "$PREPROV_DB" =~ $PREPROV_NAME_RE ]] \
    || cnm "pre-provisioned DB name '$PREPROV_DB' does not match $PREPROV_NAME_RE — refusing to migrate it"
  [[ -n "${SCHEMA_CONTRACT_PREPROVISIONED_USER:-}" && -n "${SCHEMA_CONTRACT_PREPROVISIONED_HOST:-}" ]] \
    || cnm "pre-provisioned mode needs SCHEMA_CONTRACT_PREPROVISIONED_USER and _HOST"
  DBNAME="$PREPROV_DB"; DBUSER="$SCHEMA_CONTRACT_PREPROVISIONED_USER"
  # non-empty placeholder: peer auth ignores it, but suites refuse an empty DATABASE_PASSWORD
  DBPASS="${SCHEMA_CONTRACT_PREPROVISIONED_PASSWORD:-peer-auth-no-password}"
  DBHOST="$SCHEMA_CONTRACT_PREPROVISIONED_HOST"; DBPORT="${SCHEMA_CONTRACT_PREPROVISIONED_PORT:-$DBPORT}"
  PGSUPER="env PGHOST=$DBHOST PGPORT=$DBPORT PGUSER=$DBUSER"
fi

# --- Cleanup (always; even on failure) --------------------------------------
cleanup() {
  [[ -n "$PREPROV_DB" ]] && return 0   # not ours: its owner drops it
  $PGSUPER dropdb --if-exists "$DBNAME" >/dev/null 2>&1 || true
  $PGSUPER psql -q -c "DROP ROLE IF EXISTS \"$DBUSER\";" >/dev/null 2>&1 || true
}
trap cleanup EXIT

# --- Guardrail: refuse to ever operate on a real DB --------------------------
case "$DBNAME" in
  ci_*) : ;;
  "$PREPROV_DB") [[ -n "$PREPROV_DB" ]] || cnm "empty disposable DB name" ;;
  *) cnm "disposable DB name '$DBNAME' is not ci_*-prefixed" ;;
esac

[[ -f "$FINGERPRINT_SQL" ]] || cnm "missing $FINGERPRINT_SQL"

# --- Preflight: the prerequisites this script cannot measure without --------
# Named individually (not just "postgres is unhappy") so a gate's could-not-
# measure message says exactly what a box is missing.
_prereqs="sudo psql createdb"; [[ -n "$PREPROV_DB" ]] && _prereqs="psql"
for _prereq in $_prereqs; do
  command -v "$_prereq" >/dev/null 2>&1 || cnm "prerequisite '$_prereq' not found on PATH"
done
unset _prereq
if [[ -n "$PREPROV_DB" ]]; then
  echo "Pre-provisioned database $DBNAME adopted (no role/db/extension creation, no teardown)."
  # Refuse a polluted DB BEFORE migrating or writing the reference: a reference produced
  # from a DB that already had tables is the failure.
  PREPROV_TABLES_ERR="/tmp/schema_contract_preprov_tables_${SFX}.txt"
  PREPROV_TABLES=$($PGSUPER psql -d "$DBNAME" -X -A -t -v ON_ERROR_STOP=1 \
    -c "SELECT count(*) FROM pg_catalog.pg_tables WHERE schemaname = 'public';" 2>"$PREPROV_TABLES_ERR") \
    || { cat "$PREPROV_TABLES_ERR" >&2; rm -f "$PREPROV_TABLES_ERR"; cnm "could not count public tables in pre-provisioned DB '$DBNAME'"; }
  rm -f "$PREPROV_TABLES_ERR"
  [[ "$PREPROV_TABLES" =~ ^[0-9]+$ ]] \
    || cnm "public table count of pre-provisioned DB '$DBNAME' is not a number ('$PREPROV_TABLES')"
  if [[ "$PREPROV_TABLES" -gt 0 ]]; then
    cnm "pre-provisioned DB '$DBNAME' already has a public table ($PREPROV_TABLES public tables) — it must be fresh and empty; refusing to migrate it or write the reference"
  fi
else
PREFLIGHT_ERR="/tmp/schema_contract_preflight_${SFX}.txt"
if ! $PGSUPER psql -q -c 'SELECT 1;' >/dev/null 2>"$PREFLIGHT_ERR"; then
  echo "${RED}Cannot run '$PGSUPER psql' — sudo/postgres access refused. Detail:${RST}" >&2
  cat "$PREFLIGHT_ERR" >&2
  cnm "sudo/postgres access refused (see detail above)"
fi
rm -f "$PREFLIGHT_ERR"

# --- Build a fresh, fully-migrated disposable DB -----------------------------
hdr "schema-contract: provision + migrate disposable DB ($MODE)"
echo "DB=$DBNAME  ROLE=$DBUSER  HOST=$DBHOST:$DBPORT"
$PGSUPER psql -q -c "DROP ROLE IF EXISTS \"$DBUSER\";" >/dev/null 2>&1 || true
PROV_ERR="/tmp/schema_contract_provision_${SFX}.txt"
# password via stdin, never on psql's argv (ps-visible). ON_ERROR_STOP is what makes the
# stdin form fail closed: without it psql exits 0 on a SQL error and `set -e` cannot see it
# (Reviewer F3 — measured: -c error exit 1, stdin error exit 0, stdin+flag exit 3).
if $PGSUPER psql -q -v ON_ERROR_STOP=1 >/dev/null 2>"$PROV_ERR" <<SQL
CREATE ROLE "$DBUSER" LOGIN PASSWORD '$DBPASS';
SQL
then
  [[ -s "$PROV_ERR" ]] && cat "$PROV_ERR" >&2
else
  cat "$PROV_ERR" >&2
  cnm "could not create disposable role '$DBUSER'"
fi
if $PGSUPER createdb -O "$DBUSER" "$DBNAME" >/dev/null 2>"$PROV_ERR"; then
  [[ -s "$PROV_ERR" ]] && cat "$PROV_ERR" >&2
else
  cat "$PROV_ERR" >&2
  cnm "could not create disposable database '$DBNAME'"
fi
if $PGSUPER psql -d "$DBNAME" -q -f "$EXT_SQL" >/dev/null 2>"$PROV_ERR"; then
  [[ -s "$PROV_ERR" ]] && cat "$PROV_ERR" >&2
else
  cat "$PROV_ERR" >&2
  cnm "could not install extensions ($EXT_SQL) into the disposable database"
fi
rm -f "$PROV_ERR"
echo "Provisioned + extensions installed."
fi

MIG_LOG="/tmp/schema_contract_migrate_${SFX}.log"
if ( cd "$MCP_DIR" && env \
      DATABASE_NAME="$DBNAME" DATABASE_USER="$DBUSER" DATABASE_PASSWORD="$DBPASS" \
      DATABASE_HOST="$DBHOST" DATABASE_PORT="$DBPORT" NODE_ENV="development" \
      npx tsx scripts/migrate.ts ) >"$MIG_LOG" 2>&1; then
  echo "${GRN}Migration OK${RST}"
else
  echo "${RED}Migration FAILED — cannot establish schema contract. Log tail:${RST}" >&2
  tail -25 "$MIG_LOG" >&2
  cnm "migration failed (mcp-server/scripts/migrate.ts) — nothing to compare, not a drift"
fi

# --- Extract canonical fingerprint (sorted, version-agnostic) ----------------
FRESH="/tmp/schema_contract_fresh_${SFX}.txt"
# Keep ONLY real fingerprint rows (drop any psql \pset confirmation echoes / blanks).
$PGSUPER psql -d "$DBNAME" -f "$FINGERPRINT_SQL" 2>/dev/null \
  | grep -E '^(COLUMN|CONSTRAINT|INDEX|VIEW|SEQUENCE|ENUM|TRIGGER|FUNCTION) ' \
  | LC_ALL=C sort > "$FRESH"
LINES=$(wc -l < "$FRESH")
echo "Canonical fingerprint extracted: ${LINES} schema objects."
if [[ "$LINES" -lt 50 ]]; then
  cnm "fingerprint extraction produced only ${LINES} lines (expected >=50) — extraction broke, not a drift"
fi

# =============================================================================
# EXEC — run a command against the freshly migrated disposable DB (STAGE 0c3)
# =============================================================================
if [[ "$MODE" == "exec" ]]; then
  [[ "$#" -gt 0 ]] || cnm "exec mode needs a command to run"
  hdr "schema-contract: exec against $DBNAME: $*"
  EXEC_RC=0
  env DATABASE_NAME="$DBNAME" DATABASE_USER="$DBUSER" DATABASE_PASSWORD="$DBPASS" \
      DATABASE_HOST="$DBHOST" DATABASE_PORT="$DBPORT" "$@" || EXEC_RC=$?
  [[ "$EXEC_RC" -eq 0 ]] && exit 0
  echo "${RED}exec: command exited rc=$EXEC_RC${RST}" >&2
  exit 1
fi

# =============================================================================
# REGENERATE — overwrite the committed reference
# =============================================================================
if [[ "$MODE" == "regenerate" ]]; then
  {
    echo "# Mandrel CANONICAL SCHEMA REFERENCE — committed contract for the CI drift gate."
    echo "# DO NOT EDIT BY HAND. Regenerate with:  bash scripts/schema-contract.sh regenerate"
    echo "# Generated from a fresh disposable DB migrated by mcp-server/scripts/migrate.ts."
    echo "# Format: one sorted line per schema object (see scripts/schema-fingerprint.sql)."
    echo "# Version-agnostic (catalog-derived), so pg15 tenants compare clean vs a pg16 ref."
    echo "#"
    cat "$FRESH"
  } > "$REFERENCE_FILE"
  echo "${GRN}Reference regenerated:${RST} $REFERENCE_FILE (${LINES} objects)."
  echo "Review the diff (git diff) and commit it WITH the migration that caused it."
  exit 0
fi

# =============================================================================
# VERIFY — standalone (the CI gate STAGE 0c is the copy that gates merges/deploys)
# =============================================================================
hdr "schema-contract: VERIFY fresh schema == committed reference"
if [[ ! -f "$REFERENCE_FILE" ]]; then
  echo "${YLW}Generate it once with:  bash scripts/schema-contract.sh regenerate${RST}" >&2
  cnm "no committed reference at $REFERENCE_FILE"
fi

# Strip the leading comment header from the committed reference before diffing.
REF_BODY="/tmp/schema_contract_ref_${SFX}.txt"
grep -v '^#' "$REFERENCE_FILE" | sed '/^[[:space:]]*$/d' | LC_ALL=C sort > "$REF_BODY"

if diff -u "$REF_BODY" "$FRESH" > "/tmp/schema_contract_diff_${SFX}.txt" 2>&1; then
  echo "${GRN}PASS: migrations reproduce the committed reference schema EXACTLY (${LINES} objects).${RST}"
  echo "${GRN}##########  SCHEMA CONTRACT GREEN  ##########${RST}"
  exit 0
else
  echo "${RED}FAIL: SCHEMA DRIFT — committed migrations do NOT reproduce the reference.${RST}"
  echo "${YLW}--- < reference (committed)   --- > fresh migrate (actual) ---${RST}"
  # Show only the meaningful +/- lines, not the whole file, for readability.
  grep -E '^[+-][^+-]' "/tmp/schema_contract_diff_${SFX}.txt" || cat "/tmp/schema_contract_diff_${SFX}.txt"
  echo ""
  echo "${YLW}If this change is INTENTIONAL (a migration legitimately changed the schema),${RST}"
  echo "${YLW}regenerate the reference and commit it with the migration:${RST}"
  echo "    bash scripts/schema-contract.sh regenerate"
  echo "${YLW}In a confined lane (no sudo; on a fresh, empty DATABASE_NAME DB):${RST}"
  echo '    SCHEMA_CONTRACT_PREPROVISIONED_DB="$DATABASE_NAME" SCHEMA_CONTRACT_PREPROVISIONED_USER="$DATABASE_USER" SCHEMA_CONTRACT_PREPROVISIONED_HOST="$DATABASE_HOST" bash scripts/schema-contract.sh regenerate'
  echo "${RED}##########   SCHEMA CONTRACT RED   ##########${RST}"
  exit 1
fi
