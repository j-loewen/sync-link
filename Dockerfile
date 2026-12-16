# syntax=docker/dockerfile:1

FROM node:24-alpine AS base
WORKDIR /app

# ---- Build: install workspace deps, build the admin SPA and bundle the server ------------------
# Runs on the build machine's own platform even for multi-arch images: its output (JS bundle,
# web assets) is platform-independent, so only the runtime-deps stage needs the target platform.
FROM --platform=$BUILDPLATFORM node:24-alpine AS build
WORKDIR /app
# Manifests first, so the dependency layer stays cached until a package.json changes.
COPY package.json package-lock.json ./
COPY apps/server/package.json apps/server/
COPY apps/web/package.json apps/web/
COPY packages/protocol/package.json packages/protocol/
COPY packages/core/package.json packages/core/
COPY packages/dialects/package.json packages/dialects/
COPY clients/core/package.json clients/core/
COPY clients/cordova/package.json clients/cordova/
COPY clients/node-sqlite/package.json clients/node-sqlite/
COPY clients/demo-cli/package.json clients/demo-cli/
# No install scripts needed: native modules ship prebuilt binaries.
RUN npm ci --ignore-scripts --no-audit --no-fund
COPY . .
RUN npm run build

# ---- Runtime deps: only the native modules the bundle leaves external ---------------------------
FROM base AS runtime-deps
COPY --from=build /app/apps/server/dist/package.json ./
RUN npm install --omit=dev --ignore-scripts --no-audit --no-fund \
 && rm -rf node_modules/better-sqlite3/deps node_modules/better-sqlite3/src node_modules/node-addon-api \
 && find node_modules/better-sqlite3/prebuilds -type f ! -name 'linuxmusl-*' -delete \
 && npm cache clean --force

# ---- Runtime ------------------------------------------------------------------------------------
FROM base AS runtime
ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    ADMIN_PORT=3000 \
    SYNC_PORT=3001 \
    DATA_DIR=/data \
    PUID=1000 \
    PGID=1000
RUN apk add --no-cache su-exec && mkdir -p /data && chown node:node /data
COPY --from=runtime-deps --chown=node:node /app/node_modules ./node_modules
# index.js (bundled server), drizzle/ (migrations), public/ (admin web app), package.json
COPY --from=build --chown=node:node /app/apps/server/dist ./
COPY --chmod=755 docker/entrypoint.sh /usr/local/bin/sync-link-entrypoint
EXPOSE 3000 3001
VOLUME ["/data"]
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD wget -qO- "http://127.0.0.1:${ADMIN_PORT}/api/health" > /dev/null \
   && wget -qO- "http://127.0.0.1:${SYNC_PORT}/sync/health" > /dev/null || exit 1
ENTRYPOINT ["/usr/local/bin/sync-link-entrypoint"]
CMD ["node", "index.js"]
