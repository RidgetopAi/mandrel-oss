# Multi-stage build for Mandrel Command Backend
# Optimized Node.js API server with minimal image size.
#
# BUILD CONTEXT: the REPO ROOT (docker-compose.yml / docker-compose.build.yml:
#   context: ., dockerfile: mandrel-command/backend/Dockerfile). The repo is one npm-workspaces
#   tree; the ROOT package-lock.json is the SINGLE SOURCE OF TRUTH for every member
#   (mcp-server, backend, frontend, packages/contracts), so there is no per-member
#   lockfile to drift. The backend imports the sibling workspace package @mandrel/contracts,
#   which is built (ESM + CJS) in the builder stage. We install WORKSPACE-SCOPED
#   (`npm ci -w mandrel-command-backend`) so this image only gets THIS member's dependency
#   tree resolved deterministically from the root lock. The ignore list is the root
#   .dockerignore.
#   IMAGE LAYOUT: /app is the workspace root, the backend runs from
#   /app/mandrel-command/backend; /app/{logs,uploads,data} stay the volume mount points.

# NODE BASE PINNED TO A PATCH: a floating `node:22-*` tag resolves to
# whatever image the build host has CACHED — the fleet build does not --pull, so the
# fleet stayed on 22.23.3 / 22.22.3 (sweep) past the 22.23.4 security release. An exact tag forces
# the pull. Floor asserted by mcp-server/src/tests/nodeBaseImageFloor.contract.test.ts.
# Stage 1: Dependencies stage (production-only, for the runtime node_modules)
FROM node:22.23.4-alpine AS deps
RUN apk add --no-cache libc6-compat
WORKDIR /app

# Copy the workspace manifests + the ROOT lockfile (single source of truth).
# Member package.json files are required so the workspace graph resolves; .npmrc
# carries workspace-wide npm settings (legacy-peer-deps).
COPY package.json package-lock.json .npmrc ./
COPY packages/contracts/package.json ./packages/contracts/
COPY mcp-server/package.json ./mcp-server/
COPY mandrel-command/backend/package.json ./mandrel-command/backend/
COPY mandrel-command/frontend/package.json ./mandrel-command/frontend/

# Production deps for ONLY this workspace member, deterministic from the root lock.
RUN npm ci -w mandrel-command-backend --include-workspace-root=false \
        --omit=dev --ignore-scripts && \
    npm cache clean --force

# WORKSPACE-HOISTING FIX (v0.83.8 staging: "Cannot find module 'express'").
# The root package depends on express@5 but this member pins express@4, so npm NESTS ours at
# mandrel-command/backend/node_modules/express. Because the install above is workspace-scoped
# (--include-workspace-root=false) the root's express@5 is NOT installed, so /app/node_modules has
# no express at all — yet swagger-ui-express (and anything else) is HOISTED to /app/node_modules
# and requires its `express` peer FROM THERE. Node's lookup from a hoisted package never descends
# into a member's nested node_modules, so the server died at its first require. Link the member's
# express where the hoisted peers look: they then bind the SAME express@4 the app runs.
# Guarded by src/__tests__/dockerRuntimeLayout.test.ts (builds this layout, loads every dep).
RUN ln -s ../mandrel-command/backend/node_modules/express node_modules/express && \
    node -e "require('swagger-ui-express')" && \
    test "$(node -p "require('express/package.json').version.split('.')[0]")" = "4"

# Stage 2: Build stage (full deps incl. dev for tsc)
FROM node:22.23.4-alpine AS builder
WORKDIR /app

COPY package.json package-lock.json .npmrc ./
COPY packages/contracts/package.json ./packages/contracts/
COPY mcp-server/package.json ./mcp-server/
COPY mandrel-command/backend/package.json ./mandrel-command/backend/
COPY mandrel-command/frontend/package.json ./mandrel-command/frontend/

# All deps (incl. dev) for THIS member only, deterministic from the root lock.
RUN npm ci -w mandrel-command-backend -w @mandrel/contracts --include-workspace-root=false --ignore-scripts

# Build the shared-contracts package (ESM + CJS) BEFORE the backend: its tsc and its runtime
# resolve @mandrel/contracts to packages/contracts/dist (CJS via the "require" condition).
COPY packages/contracts/ ./packages/contracts/
RUN npm run build -w @mandrel/contracts

# Copy this member's source and build it (tsc: backend/src -> backend/dist).
COPY mandrel-command/backend/ ./mandrel-command/backend/
RUN npm run build -w mandrel-command-backend

# Stage 3: Production runtime
FROM node:22.23.4-alpine AS runner

# Install minimal runtime dependencies
RUN apk add --no-cache \
    dumb-init \
    wget \
    && rm -rf /var/cache/apk/*

# Create non-root user for security
RUN addgroup -g 1001 -S aidis && \
    adduser -S aidis -u 1001

WORKDIR /app

# Copy production dependencies. npm workspaces HOIST shared deps to the workspace
# root /app/node_modules, with a few version-pinned packages under the member's own
# /app/backend/node_modules — both are needed for Node's module resolution.
COPY --from=deps /app/node_modules ./node_modules
COPY --from=deps /app/package.json ./package.json
COPY --from=deps /app/mandrel-command/backend ./mandrel-command/backend
COPY --from=builder /app/packages/contracts/package.json ./packages/contracts/package.json
COPY --from=builder /app/packages/contracts/dist ./packages/contracts/dist

# Copy built application
COPY --from=builder /app/mandrel-command/backend/dist ./mandrel-command/backend/dist
# The launch preflight. package.json's "start" is
# `node scripts/preflight-dist.cjs && node dist/server.js`, so these two files are
# RUNTIME requirements of this image, not build-time helpers: without them `npm start`
# fails with MODULE_NOT_FOUND and the container never becomes healthy. dist/ carries
# .build-manifest.json from the builder stage; the runner ships no src/ and no
# tsconfig.json, which is the sourceless case the preflight passes on the manifest alone.
COPY --from=builder /app/mandrel-command/backend/scripts/preflight-dist.cjs /app/mandrel-command/backend/scripts/dist-manifest.cjs ./mandrel-command/backend/scripts/
# .env.example is required at runtime: dotenv-safe validates process.env against it
# (its absence throws and triggers process.exit(1) in production).
COPY --from=builder /app/mandrel-command/backend/.env.example ./mandrel-command/backend/.env.example

# Create necessary directories with proper permissions
RUN mkdir -p /app/logs /app/uploads /app/data && \
    ln -s /app/logs /app/mandrel-command/backend/logs && \
    ln -s /app/uploads /app/mandrel-command/backend/uploads && \
    ln -s /app/data /app/mandrel-command/backend/data && \
    chown -R aidis:aidis /app

# Switch to non-root user
USER aidis

# The backend runs from its member dir; deps resolve via its node_modules
# and the hoisted /app/node_modules above it.
WORKDIR /app/mandrel-command/backend

# Expose backend port
EXPOSE 5000

# Health check with better error handling
HEALTHCHECK --interval=30s --timeout=10s --start-period=15s --retries=3 \
    CMD wget --no-verbose --tries=1 --spider http://localhost:5000/health || exit 1

# Environment optimization
ENV NODE_ENV=production \
    PORT=5000 \
    LOG_DIR=/app/logs \
    NODE_OPTIONS="--max-old-space-size=512" \
    NPM_CONFIG_LOGLEVEL=warn

# Use dumb-init to handle signals properly
ENTRYPOINT ["dumb-init", "--"]

# Start the backend server. package.json "start" runs scripts/preflight-dist.cjs
# first; it verifies dist/.build-manifest.json and, finding no src/ here, reports
# the sourceless case and exits 0 before node dist/server.js runs.
CMD ["npm", "start"]
