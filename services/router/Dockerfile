# syntax=docker/dockerfile:1.7
# forefi-router (Rust gRPC) — build from the repo root (build.rs reads packages/proto):
#   docker build -f services/router/Dockerfile -t forefi-router .
FROM rust:1-slim-bookworm AS build
WORKDIR /repo
COPY packages/proto packages/proto
COPY services/router services/router
WORKDIR /repo/services/router
RUN --mount=type=cache,id=forefi-cargo-registry,target=/usr/local/cargo/registry \
    --mount=type=cache,id=forefi-router-target,target=/repo/services/router/target \
    cargo build --release --locked && cp target/release/forefi-router /forefi-router

FROM debian:bookworm-slim
RUN useradd --system --uid 10001 router
COPY --from=build /forefi-router /usr/local/bin/forefi-router
USER router
ENV ROUTER_PORT=8791 RUST_LOG=info
EXPOSE 8791
# gRPC only: the check is that the port accepts connections (the executor also calls its Health RPC).
HEALTHCHECK --interval=30s --timeout=3s --start-period=10s --retries=3 CMD ["bash", "-c", "exec 3<>/dev/tcp/127.0.0.1/${ROUTER_PORT}"]
CMD ["forefi-router"]
