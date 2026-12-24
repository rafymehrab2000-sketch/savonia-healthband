#!/usr/bin/env bash
# Applies supabase/schema.sql to a throw-away local Postgres with a minimal Supabase-like auth
# schema, then runs rls_test.sql. Needs PostgreSQL 15+ binaries (initdb, pg_ctl, psql).
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"; D="$(mktemp -d)"
trap 'pg_ctl -D "$D/data" stop -m fast >/dev/null 2>&1 || true; rm -rf "$D"' EXIT
initdb -D "$D/data" -A trust -U postgres >/dev/null
pg_ctl -D "$D/data" -o "-k $D -c listen_addresses=''" -l "$D/log" -w start >/dev/null
P="psql -h $D -U postgres -v ON_ERROR_STOP=1 -q"
$P <<'SQL'
create role anon nologin; create role authenticated nologin;
create schema auth;
create table auth.users (id uuid primary key default gen_random_uuid(), email text, raw_user_meta_data jsonb, raw_app_meta_data jsonb default '{"provider":"email"}');
create function auth.uid() returns uuid language sql stable as $$ select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
grant usage on schema auth, public to anon, authenticated;
grant execute on function auth.uid() to anon, authenticated;
SQL
$P -f "$HERE/../schema.sql" 2>/dev/null
$P -f "$HERE/rls_test.sql" 2>&1 | sed -E 's/^psql:[^ ]+ NOTICE:  //'
echo "All RLS checks passed."
