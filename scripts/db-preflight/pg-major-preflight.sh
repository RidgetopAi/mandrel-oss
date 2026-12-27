#!/bin/sh
# =============================================================================
# pg-major-preflight.sh — refuse to start Postgres on a data dir of another major
# =============================================================================
# an earlier Task. It is the ENTRYPOINT of the compose `postgres` service
# (the directory scripts/db-preflight is mounted at /mandrel-db-preflight), so it runs before
# the server starts, on every start, inside the very image and volume that will be started.
#
# WHY: a Postgres data directory is readable only by the major it was written by. When the
# default image moves from one major to the next, an install whose next start picks up the new
# default would point the new server at the old cluster. Postgres itself refuses with a
# FATAL, but only after the container has been recreated and restarted in a loop; this stops
# earlier, once, with both versions named and the way out.
#
# MEASURES: the cluster's PG_VERSION file ($PGDATA/PG_VERSION, first dotted field) against the
# image's major ($PG_MAJOR, set by the official postgres images).
#   data dir missing, or has no PG_VERSION (a fresh volume)   -> start normally
#   majors equal                                              -> start normally
#   majors differ                                             -> REFUSE, exit 78
#   PG_VERSION unreadable / not a number, or $PG_MAJOR unset  -> REFUSE, exit 78. A check that
#       cannot read one side must not read as a pass.
# Starting normally = exec the image's own docker-entrypoint.sh with this script's arguments.
# =============================================================================
set -eu

PGDATA_DIR="${PGDATA:-/var/lib/postgresql/data}"
VERSION_FILE="$PGDATA_DIR/PG_VERSION"
UPGRADE_DOC="docs/reference/postgres-major-upgrade.md"

refuse() {
  {
    echo "MANDREL DATABASE PREFLIGHT: REFUSING TO START — $1"
    echo "  data directory : $PGDATA_DIR"
    echo "  Nothing was changed. To upgrade, restore a dump into a NEW volume (POSTGRES_DATA_VOLUME_KEY=postgres_data_pg16)"
    echo "  or pin PGVECTOR_IMAGE to the image the data was written by. See $UPGRADE_DOC."
  } >&2
  exit 78
}

if [ -f "$VERSION_FILE" ]; then
  data_version="$(tr -d '[:space:]' < "$VERSION_FILE" 2>/dev/null)" || data_version=""
  data_major="${data_version%%.*}"
  case "$data_major" in
    ''|*[!0-9]*) refuse "the data directory's PG_VERSION is unreadable or not a version number (got '$data_version')" ;;
  esac
  image_major="${PG_MAJOR:-}"
  case "$image_major" in
    ''|*[!0-9]*) refuse "this image's major version is unknown (PG_MAJOR='$image_major'), so the data directory's version $data_major cannot be checked" ;;
  esac
  if [ "$data_major" != "$image_major" ]; then
    refuse "the data directory was written by PostgreSQL $data_major but this image is PostgreSQL $image_major"
  fi
fi

exec docker-entrypoint.sh "$@"
