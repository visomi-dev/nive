ARG NODE_IMAGE=node:24.15.0-bookworm-slim@sha256:4e6b70dd6cbfc88c8157ba19aa3d9f9cce6ba4703576d55459e45efcbc9c5f5d

FROM ${NODE_IMAGE} AS node-runtime

# Use the pinned image directly so Podman can cache the dependency layers.
FROM ${NODE_IMAGE} AS base

ENV PNPM_HOME=/pnpm
ENV PATH=$PNPM_HOME:$PATH
ENV NX_DAEMON=false

RUN corepack enable && corepack prepare pnpm@12.15.0 --activate

FROM base AS deps

WORKDIR /workspace

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY patches ./patches

RUN HUSKY=0 pnpm install --frozen-lockfile

FROM deps AS workspace

COPY . .

FROM deps AS database-init

COPY libs/backend/db/tools/migrate.mjs ./libs/backend/db/tools/migrate.mjs
COPY libs/backend/db/src/lib/migrations ./libs/backend/db/src/lib/migrations

CMD ["node", "libs/backend/db/tools/migrate.mjs"]

FROM workspace AS development

ENV NODE_ENV=development

CMD ["node", "tools/development/live-reload.mjs"]

FROM workspace AS build

ARG APP_NAME=web-gateway

RUN case "$APP_NAME" in \
      web-api) printf '%s\n' 'dist/apps/web/api/main.js' > app-entrypoint ;; \
      web-gateway) printf '%s\n' 'dist/apps/web/gateway/main.js' > app-entrypoint ;; \
      jobs-worker) printf '%s\n' 'dist/apps/jobs/worker/main.js' > app-entrypoint ;; \
      web-realtime) printf '%s\n' 'dist/apps/web/realtime/main.js' > app-entrypoint ;; \
      *) exit 1 ;; \
    esac \
    && if [ "$APP_NAME" = "jobs-worker" ]; then \
         apt-get update && apt-get install -y --no-install-recommends gcc libc6-dev \
           && rm -rf /var/lib/apt/lists/*; \
       fi \
    && pnpm nx build "$APP_NAME" \
    && if [ "$APP_NAME" = web-gateway ]; then \
         test -f dist/apps/web/app/server/server.mjs \
           && test -f dist/apps/web/app/browser/en/ngsw.json \
           && test -f dist/apps/web/app/browser/es/ngsw.json; \
       elif [ "$APP_NAME" = jobs-worker ]; then \
         test -f dist/apps/jobs/worker/assistant-child.js \
           && test -f dist/apps/jobs/worker/pdf-reader.js \
           && test -f dist/apps/jobs/worker/pdf-child.js \
           && test -x dist/apps/jobs/worker/pdf-isolate \
           && test -x /bin/bash && test -x /usr/bin/setpriv; \
       fi

# The isolated test context supplies the host build and the local preload's sources.
FROM deps AS test-runtime

ARG APP_NAME=web-gateway

ENV APP_NAME=${APP_NAME}
# The same jobs-worker image supports payment delivery in the production runtime.
ENV PAYMENT_REMINDERS=off

COPY tsconfig.base.json ./
COPY apps ./apps
COPY libs ./libs
COPY prebuilt ./dist/apps/web

CMD ["sh", "-c", "exec node \"dist/apps/web/${APP_NAME#web-}/main.js\""]

FROM base AS production-deps

WORKDIR /app

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY patches ./patches

RUN pnpm install --frozen-lockfile --prod --ignore-scripts

FROM node-runtime AS runtime

ARG APP_NAME=web-gateway

WORKDIR /app

ENV NODE_ENV=production
ENV HOST=0.0.0.0
ENV PORT=8080
ENV APP_NAME=${APP_NAME}

COPY --from=production-deps /app/node_modules ./node_modules
COPY package.json ./
COPY --from=build /workspace/dist/apps ./dist/apps
COPY --from=build /workspace/app-entrypoint ./app-entrypoint
COPY --from=build /workspace/libs/backend/db/tools/migrate.mjs ./libs/backend/db/tools/migrate.mjs
COPY --from=build /workspace/libs/backend/db/src/lib/migrations ./libs/backend/db/src/lib/migrations

# Keep the existing provider pre-deploy command valid without changing provider configuration.
RUN mkdir -p libs/backend/shared/tools/database \
    && ln -s ../../../db/tools/migrate.mjs libs/backend/shared/tools/database/migrate.mjs

USER node

EXPOSE 8080

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 CMD ["node", "-e", "const app = process.env.APP_NAME; if (app === 'jobs-worker') process.exit(0); const paths = { 'web-gateway': '/healthz', 'web-realtime': '/health' }; const options = { hostname: '127.0.0.1', port: process.env.PORT ?? '8080', path: paths[app] ?? '/', headers: app === 'web-gateway' ? { host: 'healthcheck.railway.app' } : {} }; require('node:http').get(options, (response) => { response.resume(); response.on('end', () => process.exit(response.statusCode < 400 ? 0 : 1)); }).on('error', () => process.exit(1));"]

CMD ["sh", "-c", "exec node \"$(cat app-entrypoint)\""]
