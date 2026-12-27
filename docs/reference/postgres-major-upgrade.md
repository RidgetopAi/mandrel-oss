# Postgres major-version upgrade

The default database image is Postgres 16 with pgvector 0.8.7, pinned by digest in `docker-compose.yml`.
A Postgres data directory can be read only by the major version that wrote it, so the `postgres`
container runs `scripts/db-preflight/pg-major-preflight.sh` before the server starts, and **refuses**
(exit 78) when the volume's `PG_VERSION` major differs from the image's. The message names both versions
and points here. Nothing on the volume is touched.

## You were refused: which way out?

**A. Stay on the old major for now.** Set `PGVECTOR_IMAGE` in your env file to the image the data was
written by (for a Postgres 15 volume from an older install: `ankane/pgvector:v0.5.1`), then
`docker compose up -d`.

**B. Move to the pinned stack.** Dump, start the new server on a new volume, restore:

```bash
# 1. dump from the OLD stack while it still runs (old image still configured)
docker compose exec -T postgres pg_dump -U "${POSTGRES_USER:-mandrel}" -Fc "${POSTGRES_DB:-mandrel}" > mandrel.dump
docker compose down
# 2. choose a NEW volume for the new major; leave the old one as your rollback
echo 'POSTGRES_DATA_VOLUME_KEY=postgres_data_pg16' >> .env      # and unset PGVECTOR_IMAGE if you set it
docker compose up -d postgres
# 3. restore into the new server
docker compose exec -T postgres pg_restore -U "${POSTGRES_USER:-mandrel}" -d "${POSTGRES_DB:-mandrel}" --no-owner < mandrel.dump
docker compose up -d
```

Keep the old volume (`<project>_postgres_data`) until you have checked the new install.

## After the restore

Bring the extension and the planner statistics up to date in the new server:

```bash
docker compose exec -T postgres psql -U "${POSTGRES_USER:-mandrel}" -d "${POSTGRES_DB:-mandrel}" -c 'ALTER EXTENSION vector UPDATE;'
docker compose exec -T postgres psql -U "${POSTGRES_USER:-mandrel}" -d "${POSTGRES_DB:-mandrel}" -c 'ANALYZE;'
```
