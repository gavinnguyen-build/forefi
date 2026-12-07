# syntax=docker/dockerfile:1.7
# @forefi/admin (Next.js) — build from the repo root:
#   docker build -f apps/admin/Dockerfile -t forefi-admin .
FROM node:24-slim AS base
ENV PNPM_HOME=/pnpm PATH=/pnpm:$PATH CI=true PNPM_CONFIG_STRICT_DEP_BUILDS=false NEXT_TELEMETRY_DISABLED=1
RUN npm install -g pnpm@12.5.1 >/dev/null
WORKDIR /repo

FROM base AS build
COPY pnpm-lock.yaml pnpm-workspace.yaml package.json .npmrc ./
RUN --mount=type=cache,id=forefi-pnpm,target=/pnpm/store pnpm fetch
COPY . .
RUN --mount=type=cache,id=forefi-pnpm,target=/pnpm/store pnpm install --offline --frozen-lockfile --filter "@forefi/admin..."
RUN pnpm --filter @forefi/admin build

FROM node:24-slim
ENV NODE_ENV=production NEXT_TELEMETRY_DISABLED=1 PORT=8796
WORKDIR /repo
COPY --from=build /repo/package.json ./
COPY --from=build /repo/node_modules ./node_modules
COPY --from=build /repo/apps/admin ./apps/admin
USER node
WORKDIR /repo/apps/admin
EXPOSE 8796
# Everything is behind HTTP Basic auth: 401 means the server is up.
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+process.env.PORT+'/').then(r=>process.exit(r.status<500?0:1)).catch(()=>process.exit(1))"
CMD ["sh", "-c", "exec node_modules/.bin/next start -p ${PORT}"]
