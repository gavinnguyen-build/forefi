# syntax=docker/dockerfile:1.7
# @forefi/positions — build from the repo root (pnpm workspace):
#   docker build -f services/positions/Dockerfile -t forefi-positions .
# pnpm 12 isolated node_modules: `pnpm fetch` fills the store from the lockfile alone (cached layer),
# then `pnpm deploy` writes a self-contained copy of this service with only its own dependency tree
# (workspace packages injected). It lands at the same path as in the repo, next to packages/proto,
# so repo-relative paths (router.proto) still resolve.
FROM node:24-slim AS base
ENV PNPM_HOME=/pnpm PATH=/pnpm:$PATH CI=true PNPM_CONFIG_STRICT_DEP_BUILDS=false
RUN npm install -g pnpm@12.5.1 >/dev/null
WORKDIR /repo

FROM base AS deps
COPY pnpm-lock.yaml pnpm-workspace.yaml package.json .npmrc ./
RUN --mount=type=cache,id=forefi-pnpm,target=/pnpm/store pnpm fetch
COPY . .
RUN --mount=type=cache,id=forefi-pnpm,target=/pnpm/store pnpm --filter "@forefi/positions" deploy /out && rm -rf /out/test /out/Dockerfile

FROM node:24-slim
ENV NODE_ENV=production POSITIONS_PORT=8792
WORKDIR /repo
COPY --from=deps /repo/tsconfig.base.json ./
COPY --from=deps /repo/packages/proto ./packages/proto
COPY --from=deps /out ./services/positions
USER node
WORKDIR /repo/services/positions
EXPOSE 8792
HEALTHCHECK --interval=30s --timeout=5s --start-period=40s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+process.env.POSITIONS_PORT+'/health').then(r=>r.json()).then(j=>process.exit(j.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "--import", "tsx", "src/main.ts"]
