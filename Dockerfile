# syntax=docker/dockerfile:1.7
# Yene Store API: production image (R7).
#   docker build -t yenestore-api .
#   docker run --env-file .env.production -p 4100:4100 yenestore-api
# The container applies migrations on start (RUN_MIGRATIONS=false to skip). With several copies,
# migrations take turns under a database lock (scripts/migrate.ts), so starting two at once is safe.
# One-off tasks use the same image:
#   docker run --rm --env-file .env.production yenestore-api node dist/scripts/migrate.js
#   docker run --rm --env-file .env.production yenestore-api node dist/scripts/backup-now.js
#   docker run --rm --env-file .env.production -e RESTORE_DATABASE_URL=… yenestore-api node dist/scripts/restore-check.js

# Alpine 3.22: the newest Alpine that still ships the PostgreSQL 16 client. The backup tools must
# match the database's major version (a newer pg_restore writes settings an older server refuses).
# For a PostgreSQL 17 database: --build-arg PG_CLIENT=postgresql17-client (any Alpine works).
ARG NODE_VERSION=24-alpine3.22
ARG PG_CLIENT=postgresql16-client

FROM node:${NODE_VERSION} AS deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN --mount=type=cache,target=/root/.npm npm ci --no-audit --no-fund

FROM deps AS build
COPY . .
RUN npm run build

FROM node:${NODE_VERSION} AS prod-deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN --mount=type=cache,target=/root/.npm npm ci --omit=dev --ignore-scripts --no-audit --no-fund

FROM node:${NODE_VERSION} AS runner
ARG PG_CLIENT
# tini for clean stops; pg_dump and pg_restore (matching the database) for the daily backup.
RUN apk add --no-cache tini ${PG_CLIENT}
ENV NODE_ENV=production \
    PORT=4100
WORKDIR /app
COPY --from=prod-deps --chown=node:node /app/node_modules ./node_modules
COPY --from=build --chown=node:node /app/dist ./dist
COPY --chown=node:node package.json ./
COPY --chown=node:node src/db/migrations ./src/db/migrations
# The home page's own pictures, served at /_w/ (routes/short.ts).
COPY --chown=node:node web-assets ./web-assets
COPY --chown=node:node --chmod=755 docker-entrypoint.sh ./
USER node
EXPOSE 4100
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||4100)+'/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
# tini passes SIGTERM on, so the server finishes its requests and the job round before stopping.
ENTRYPOINT ["/sbin/tini", "--"]
CMD ["./docker-entrypoint.sh"]
