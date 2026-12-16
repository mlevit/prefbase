# Prefbase server image, with the built admin UI.
#
#   docker build -t prefbase apps/prefbase
#
# The build context is this directory, the workspace root: it holds package.json, bun.lock and bunfig.toml.
# Dockerfile.dockerignore (next to this file) sends only those, the workspace manifests, server/ and ui/.
# Both base images are pinned by tag and digest. Bump the tag and the digest together.
FROM oven/bun:1.3.14-alpine@sha256:5acc90a93e91ff07bf72aa90a7c9f0fa189765aec90b47bdbf2152d2196383c0 AS workspace

WORKDIR /repo
# A frozen install checks the whole workspace, so it needs every workspace manifest, not only the server's.
# The glob covers a workspace one or two levels down (server/, sdks/node/).
COPY package.json bun.lock bunfig.toml ./
COPY --parents */package.json */*/package.json ./

# --ignore-scripts: better-sqlite3 has a binding.gyp, so bun would run `node-gyp rebuild` for it, and this image has
# no Python or compiler. Its package ships prebuilt binaries (linux musl, arm64 and x64), and it loads those.
# bunfig.toml sets the same, and the flag keeps the image safe if that file changes.

# Build stage: all dependencies, then the TypeScript build.
FROM workspace AS build

RUN bun install --linker hoisted --frozen-lockfile --ignore-scripts --filter @prefbase/server
COPY server/ server/
WORKDIR /repo/server
RUN bun run build

# UI stage: the admin UI's dependencies, then the Vite build. Only ui/dist reaches the runtime image.
FROM workspace AS ui

RUN bun install --linker hoisted --frozen-lockfile --ignore-scripts --filter @prefbase/ui
COPY ui/ ui/
WORKDIR /repo/ui
RUN bun run build

# Production dependencies only. Hoisted, so node_modules holds real directories, not links.
FROM workspace AS prod-deps

RUN bun install --linker hoisted --frozen-lockfile --ignore-scripts --production --filter @prefbase/server

# Runtime: Node 22 LTS runs the server. bun is only the build tool.
FROM node:22-alpine@sha256:1314fb30ec37592d5845e5a160d522c0e680972aa534549940b8d73bde88481a

# Nothing runs npm, npx or corepack at run time, and the bundled copies carry CVEs, so remove them.
# /data holds the SQLite database. The image's own `node` user (uid 1000) owns it.
RUN rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack \
    && rm -f /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack \
    && mkdir /data \
    && chown node:node /data
WORKDIR /app
# root owns the code, so the server cannot change it. package.json sets "type": "module" for dist/.
COPY --from=prod-deps /repo/node_modules ./node_modules
COPY server/package.json ./
COPY server/migrations/ ./migrations/
COPY --from=build /repo/server/dist ./dist/
# The static files of the admin UI. The server serves them from PREFBASE_UI_DIR.
COPY --from=ui /repo/ui/dist ./ui/
USER node
ENV NODE_ENV=production
ENV PREFBASE_UI_DIR=/app/ui
ENV PREFBASE_BIND=0.0.0.0
ENV PREFBASE_PORT=8841
ENV PREFBASE_DATABASE_URL=sqlite:/data/prefbase.db
EXPOSE 8841
HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
    CMD wget -qO- "http://127.0.0.1:${PREFBASE_PORT}/health" || exit 1
CMD ["node", "dist/main.js"]
