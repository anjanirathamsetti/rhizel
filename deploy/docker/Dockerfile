# syntax=docker/dockerfile:1.7
#
# Rhizel server image (collector + UI).
#
#   docker build -f deploy/docker/Dockerfile -t rhizel .
#   docker run -p 4300:4300 -e DATABASE_URL=postgres://… rhizel        # external PostgreSQL (production)
#   docker run -p 4300:4300 -v rhizel-data:/data rhizel              # embedded PostgreSQL in /data
#
ARG NODE_VERSION=22.18.0

# ---- deps: install the workspace once, cached on the lockfile -------------------------------
FROM node:${NODE_VERSION}-alpine AS deps
WORKDIR /repo
COPY package.json package-lock.json ./
COPY packages/contract/package.json packages/contract/
COPY packages/shared/package.json packages/shared/
COPY sdks/node-tracer/package.json sdks/node-tracer/
COPY rhizel/backend/package.json rhizel/backend/
COPY rhizel/frontend/package.json rhizel/frontend/
COPY examples/node/express-basic/package.json examples/node/express-basic/
COPY examples/node/nestjs-typeorm/package.json examples/node/nestjs-typeorm/
RUN npm ci --no-audit --no-fund

# ---- build: contract types, then the Next.js standalone server (bundles backend + shared) ---
FROM deps AS build
COPY tsconfig.base.json ./
COPY packages/contract packages/contract
COPY packages/shared packages/shared
COPY rhizel/backend rhizel/backend
COPY rhizel/frontend rhizel/frontend
ENV NEXT_TELEMETRY_DISABLED=1 \
    RHIZEL_STANDALONE=1
RUN npm run build -w @rhizel/types && npm run build -w rhizel/frontend

# ---- runtime: only the standalone bundle ----------------------------------------------------
FROM node:${NODE_VERSION}-alpine AS runtime
WORKDIR /app
ENV NODE_ENV=production \
    NEXT_TELEMETRY_DISABLED=1 \
    PORT=4300 \
    HOSTNAME=0.0.0.0 \
    RHIZEL_DATA_DIR=/data

RUN addgroup -S rhizel && adduser -S -G rhizel rhizel \
 && mkdir -p /data && chown rhizel:rhizel /data

COPY --from=build --chown=rhizel:rhizel /repo/rhizel/frontend/.next/standalone ./
COPY --from=build --chown=rhizel:rhizel /repo/rhizel/frontend/.next/static ./rhizel/frontend/.next/static

USER rhizel
VOLUME ["/data"]
EXPOSE 4300

HEALTHCHECK --interval=30s --timeout=3s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+process.env.PORT+'/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "rhizel/frontend/server.js"]
