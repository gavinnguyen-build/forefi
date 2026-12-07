# syntax=docker/dockerfile:1.7
# Web build of the mobile app (390×844 demo; a phone frame on desktop browsers), served by nginx.
#   docker build -f apps/mobile/Dockerfile --build-arg EXPO_PUBLIC_API_URL=https://api.example.com -t forefi-web .
# EXPO_PUBLIC_* values are baked into the bundle at build time (they are public by design — no secrets).
FROM node:24-slim AS base
ENV PNPM_HOME=/pnpm PATH=/pnpm:$PATH CI=true PNPM_CONFIG_STRICT_DEP_BUILDS=false EXPO_NO_TELEMETRY=1
RUN npm install -g pnpm@12.5.1 >/dev/null
WORKDIR /repo

FROM base AS build
COPY pnpm-lock.yaml pnpm-workspace.yaml package.json .npmrc ./
RUN --mount=type=cache,id=forefi-pnpm,target=/pnpm/store pnpm fetch
COPY . .
RUN --mount=type=cache,id=forefi-pnpm,target=/pnpm/store pnpm install --offline --frozen-lockfile --filter "@forefi/mobile..."
ARG EXPO_PUBLIC_API_URL
ARG EXPO_PUBLIC_PRIVY_APP_ID=""
ARG EXPO_PUBLIC_PRIVY_CLIENT_ID=""
ARG EXPO_PUBLIC_PRIVY_SIGNER_ID=""
ARG EXPO_PUBLIC_PRIVY_POLICY_ID=""
RUN test -n "$EXPO_PUBLIC_API_URL" || (echo "EXPO_PUBLIC_API_URL build arg is required" && exit 1)
WORKDIR /repo/apps/mobile
RUN EXPO_PUBLIC_API_URL="$EXPO_PUBLIC_API_URL" EXPO_PUBLIC_PRIVY_APP_ID="$EXPO_PUBLIC_PRIVY_APP_ID" EXPO_PUBLIC_PRIVY_CLIENT_ID="$EXPO_PUBLIC_PRIVY_CLIENT_ID" \
    EXPO_PUBLIC_PRIVY_SIGNER_ID="$EXPO_PUBLIC_PRIVY_SIGNER_ID" EXPO_PUBLIC_PRIVY_POLICY_ID="$EXPO_PUBLIC_PRIVY_POLICY_ID" \
    npx expo export --platform web --output-dir /web

FROM nginx:1.29-alpine
COPY infra/web/nginx.conf /etc/nginx/conf.d/default.conf
COPY --from=build /web /usr/share/nginx/html
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=3s --retries=3 CMD wget -qO- http://127.0.0.1:8080/healthz >/dev/null || exit 1
