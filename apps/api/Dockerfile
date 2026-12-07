# syntax=docker/dockerfile:1.7
# forefi-api (FastAPI) — build from the repo root:
#   docker build -f apps/api/Dockerfile -t forefi-api .
FROM python:3.12-slim AS build
COPY --from=ghcr.io/astral-sh/uv:0.9 /uv /usr/local/bin/uv
ENV UV_COMPILE_BYTECODE=1 UV_LINK_MODE=copy UV_PYTHON_DOWNLOADS=never
WORKDIR /srv/apps/api
COPY apps/api/pyproject.toml apps/api/uv.lock ./
RUN --mount=type=cache,id=forefi-uv,target=/root/.cache/uv uv sync --frozen --no-dev --no-install-project
COPY apps/api/forefi_api ./forefi_api
RUN --mount=type=cache,id=forefi-uv,target=/root/.cache/uv uv sync --frozen --no-dev

FROM python:3.12-slim
RUN useradd --system --uid 10001 api
# Same layout as the repo (settings look for <repo>/.env; there is none in the image — env comes from compose).
WORKDIR /srv/apps/api
COPY --from=build /srv/apps/api /srv/apps/api
ENV PATH=/srv/apps/api/.venv/bin:$PATH PYTHONUNBUFFERED=1 API_PORT=8787
USER api
EXPOSE 8787
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD python -c "import json,os,sys,urllib.request; r=urllib.request.urlopen('http://127.0.0.1:%s/health' % os.environ['API_PORT'], timeout=4); sys.exit(0 if json.load(r).get('ok') else 1)"
CMD ["sh", "-c", "exec uvicorn forefi_api.main:app --host 0.0.0.0 --port ${API_PORT} --proxy-headers --forwarded-allow-ips='*'"]
