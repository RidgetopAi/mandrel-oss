# Contributing

Contributions are welcome. Full contributing guidelines are coming; until then, open an issue to discuss a change before sending a pull request, and run `bash scripts/oss-gate.sh` before you submit (or, where the network is off, `bash scripts/oss-gate.sh --deps-only` with the network on, then `bash scripts/oss-gate.sh --installed` without it).

## Developing Mandrel

Users install with `./install.sh` (see the README). To work on Mandrel itself you run the
services from source on the host. Prerequisites: Node.js 18+ and a container runtime with compose
(for PostgreSQL 16 + pgvector).

```bash
git clone https://github.com/RidgetopAi/mandrel-oss.git
cd mandrel-oss
cp .env.example .env        # then set POSTGRES_PASSWORD (any value) in .env
# Pin the dev PostgreSQL to a fixed host port no host install uses:
printf 'MANDREL_POSTGRES_HOST_PORT=55432\n' >> .env
# ...and point the services you run on the host at it (an exported variable wins over
# any .env file they read):
export DATABASE_PORT=55432
npm run setup
docker compose up -d postgres
npm run migrate
npm run dev:mcp             # MCP server
npm run dev:command         # Dashboard
```

The container stack gives PostgreSQL no fixed host port unless you pin it. Skip the
two pinning steps and `npm run migrate` either finds nothing on 5432 or, if you already run
PostgreSQL on the host, migrates that database instead.
