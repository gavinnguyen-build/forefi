#!/bin/sh
# Applies infra/supabase/migrations/*.sql in order, each once, each in one transaction.
# Applied files are recorded in public.schema_migrations (name + sha256). A file that was
# applied and has since changed stops the run: write a new migration instead.
#   DATABASE_URL=postgresql://… sh infra/migrate.sh [dir]
set -eu
DIR="${1:-/migrations}"
: "${DATABASE_URL:?DATABASE_URL is required}"
PSQL="psql $DATABASE_URL -v ON_ERROR_STOP=1 -X -q -t -A"

$PSQL -c "create table if not exists public.schema_migrations (name text primary key, sha256 text not null, applied_at timestamptz not null default now())"

for f in $(ls "$DIR"/*.sql | sort); do
  name=$(basename "$f")
  sum=$(sha256sum "$f" | cut -d' ' -f1)
  have=$($PSQL -c "select sha256 from public.schema_migrations where name = '$name'")
  if [ -n "$have" ]; then
    if [ "$have" != "$sum" ]; then echo "migrate: $name changed after it was applied — refusing" >&2; exit 1; fi
    echo "migrate: $name already applied"
    continue
  fi
  echo "migrate: applying $name"
  $PSQL -1 -f "$f" -c "insert into public.schema_migrations (name, sha256) values ('$name', '$sum')"
done
echo "migrate: up to date"
