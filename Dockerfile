FROM node:24-alpine AS deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci

FROM node:24-alpine AS build-fullstack
WORKDIR /app
ENV EDITION=fullstack NEXT_TELEMETRY_DISABLED=1 NEXT_STANDALONE=1
COPY --from=deps /app/node_modules ./node_modules
COPY . .
RUN npm run build:fullstack
# The migration CLI needs pg and its locked transitive dependencies at runtime.
RUN mkdir /migration-deps && cp -R node_modules/pg* node_modules/postgres-* \
    node_modules/split2 node_modules/xtend /migration-deps/

FROM node:24-alpine AS fullstack
WORKDIR /app
ENV NODE_ENV=production \
    EDITION=fullstack \
    PORT=3000 \
    HOSTNAME=0.0.0.0 \
    NEXT_TELEMETRY_DISABLED=1

RUN addgroup --system --gid 1001 nodejs && \
    adduser --system --uid 1001 -G nodejs nextjs
COPY --from=build-fullstack --chown=1001:1001 /app/.next/standalone ./
COPY --from=build-fullstack --chown=1001:1001 /app/.next/static ./.next/static
COPY --from=build-fullstack --chown=1001:1001 /app/public ./public
COPY --from=build-fullstack --chown=1001:1001 /app/db ./db
COPY --from=build-fullstack --chown=1001:1001 /app/scripts/migrate.mjs ./scripts/migrate.mjs
COPY --from=build-fullstack --chown=1001:1001 /migration-deps/ ./node_modules/
RUN mkdir -p .next/cache && chown 1001:1001 .next/cache

USER 1001:1001
EXPOSE 3000
HEALTHCHECK --interval=10s --timeout=5s --start-period=20s --retries=3 \
    CMD ["node", "-e", "fetch('http://127.0.0.1:3000/api/health').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"]
CMD ["node", "server.js"]

FROM node:24-alpine AS build-web
WORKDIR /app
# optional: where the fullstack edition runs, so old short links (?d=<id>) are sent there
ARG NEXT_PUBLIC_FULLSTACK_URL=
ENV NEXT_TELEMETRY_DISABLED=1 NEXT_PUBLIC_FULLSTACK_URL=$NEXT_PUBLIC_FULLSTACK_URL
COPY --from=deps /app/node_modules ./node_modules
COPY . .
RUN npm run build

# Keep web last so a plain Docker build produces the static edition.
FROM nginxinc/nginx-unprivileged:alpine AS web
COPY deploy/nginx.conf /etc/nginx/conf.d/default.conf
COPY --from=build-web /app/out/ /usr/share/nginx/html/

USER 101:101
EXPOSE 8080
HEALTHCHECK --interval=10s --timeout=5s --start-period=20s --retries=3 \
    CMD ["wget", "-q", "-O", "/dev/null", "http://127.0.0.1:8080/"]
