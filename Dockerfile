# Elifoot 98 Online: builds the app and serves it with server/server.mjs, which also keeps the
# visit counters (page opens, tabs open now; see /stats). Used by Coolify's "Dockerfile" build pack.

FROM node:22-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY . .
# The game bundle is stored with Git LFS upstream; a clone without LFS has a ~130-byte pointer instead,
# and the game would not boot. Fail the build loudly rather than deploy that.
RUN size=$(stat -c %s src/assets/elifoot/elifoot98.jsdos) && [ "$size" -gt 1000000 ] \
  || (echo "src/assets/elifoot/elifoot98.jsdos is a Git LFS pointer ($size bytes), not the game bundle" && exit 1)
RUN npm run build:prod

FROM node:22-alpine
WORKDIR /app
ENV NODE_ENV=production PORT=3000 WWW_DIR=/app/www DATA_DIR=/data
COPY --from=build /app/www ./www
COPY server/server.mjs ./server.mjs
RUN mkdir -p /data && chown node:node /data
USER node
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=3s --start-period=10s CMD wget -qO- http://127.0.0.1:3000/api/health >/dev/null || exit 1
CMD ["node", "server.mjs"]
