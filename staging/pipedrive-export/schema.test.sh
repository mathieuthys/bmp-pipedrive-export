#!/usr/bin/env bash
# Tests schema.sql and teardown.sql on a disposable Postgres (never on a real project).
# Usage: PGHOST=/tmp PGPORT=5433 PGUSER=postgres bash staging/pipedrive-export/schema.test.sh
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
db="pd_export_test_$$"
pass=0; fail=0
ok()  { pass=$((pass+1)); echo "ok - $1"; }
bad() { fail=$((fail+1)); echo "not ok - $1"; }
q()   { psql -X -v ON_ERROR_STOP=1 -qtA -d "$db" -c "$1"; }
cleanup() { dropdb --if-exists "$db" >/dev/null 2>&1 || true; dropdb --if-exists "${db}_prod" >/dev/null 2>&1 || true; }
trap cleanup EXIT

stub() { # minimal stand-ins for the Supabase roles and storage schema
  psql -X -qtA -d "$1" -v ON_ERROR_STOP=1 >/dev/null <<'SQL'
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='anon') THEN CREATE ROLE anon NOLOGIN; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='authenticated') THEN CREATE ROLE authenticated NOLOGIN; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='service_role') THEN CREATE ROLE service_role NOLOGIN BYPASSRLS; END IF;
END $$;
CREATE SCHEMA IF NOT EXISTS storage;
CREATE TABLE IF NOT EXISTS storage.buckets (id text PRIMARY KEY, name text, public boolean);
CREATE TABLE IF NOT EXISTS storage.objects (id bigserial PRIMARY KEY, bucket_id text, name text);
ALTER TABLE storage.objects ENABLE ROW LEVEL SECURITY;
-- Supabase grants new public functions and tables to the API roles by default; the setup must undo that.
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON FUNCTIONS TO anon, authenticated, service_role;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON TABLES TO anon, authenticated, service_role;
SQL
}

# 1. Refuses to install on a database that looks like production.
createdb "${db}_prod"; stub "${db}_prod"
psql -X -qtA -d "${db}_prod" -c "CREATE TABLE public.crm_contacts(id int)" >/dev/null
if psql -X -v ON_ERROR_STOP=1 -qtA -d "${db}_prod" -f "$here/schema.sql" >/dev/null 2>&1; then bad "schema refuses a production-looking database"; else ok "schema refuses a production-looking database"; fi
[ "$(psql -X -qtA -d "${db}_prod" -c "SELECT count(*) FROM pg_namespace WHERE nspname='pd_export'")" = 0 ] && ok "nothing created on refusal" || bad "nothing created on refusal"

# 2. Installs on an empty staging database, twice (re-runnable).
createdb "$db"; stub "$db"
psql -X -v ON_ERROR_STOP=1 -qtA -d "$db" -f "$here/schema.sql" >/dev/null && ok "schema installs" || bad "schema installs"
psql -X -v ON_ERROR_STOP=1 -qtA -d "$db" -f "$here/schema.sql" >/dev/null && ok "schema re-runs cleanly" || bad "schema re-runs cleanly"
[ "$(q "SELECT public FROM storage.buckets WHERE id='pipedrive-export'")" = f ] && ok "bucket is private" || bad "bucket is private"

# 3. Nobody but service_role can read or call anything.
[ "$(q "SELECT bool_and(relrowsecurity) FROM pg_class WHERE relnamespace='pd_export'::regnamespace AND relkind='r'")" = t ] && ok "RLS on every table" || bad "RLS on every table"
for role in anon authenticated; do
  if psql -X -v ON_ERROR_STOP=1 -qtA -d "$db" -c "SET ROLE $role; SELECT count(*) FROM pd_export.records" >/dev/null 2>&1; then bad "$role cannot read records"; else ok "$role cannot read records"; fi
  if psql -X -v ON_ERROR_STOP=1 -qtA -d "$db" -c "SET ROLE $role; SELECT public.pd_export_reconcile(gen_random_uuid())" >/dev/null 2>&1; then bad "$role cannot call reconcile"; else ok "$role cannot call reconcile"; fi
done

fns=$(q "SELECT string_agg(oid::regprocedure::text, ' ') FROM pg_proc WHERE proname LIKE 'pd_export_%'")
[ "$(q "SELECT count(*) FROM pg_proc WHERE proname LIKE 'pd_export_%'")" = 9 ] && ok "9 export functions" || bad "9 export functions: $fns"
[ "$(q "SELECT count(*) FROM pg_proc p WHERE proname LIKE 'pd_export_%' AND (has_function_privilege('anon', p.oid, 'EXECUTE') OR has_function_privilege('authenticated', p.oid, 'EXECUTE'))")" = 0 ] \
  && ok "no export function callable by anon or authenticated (despite Supabase default grants)" || bad "functions callable by API roles"
[ "$(q "SELECT count(*) FROM pg_proc p WHERE proname LIKE 'pd_export_%' AND NOT has_function_privilege('service_role', p.oid, 'EXECUTE')")" = 0 ] && ok "service_role can call every export function" || bad "service_role execute"
[ "$(q "SELECT count(*) FROM pg_proc p WHERE proname LIKE 'pd_export_%' AND p.proacl::text LIKE '%=X/%' AND p.proacl::text ~ '(^|[{,])=X'")" = 0 ] && ok "no PUBLIC execute" || bad "PUBLIC execute"
[ "$(q "SELECT count(*) FROM pg_tables WHERE schemaname='pd_export' AND (has_table_privilege('anon', schemaname||'.'||tablename, 'SELECT') OR has_table_privilege('authenticated', schemaname||'.'||tablename, 'SELECT'))")" = 0 ] && ok "no table readable by API roles" || bad "tables readable by API roles"
[ "$(q "SELECT count(*) FROM pg_policies WHERE schemaname IN ('storage','pd_export')")" = 0 ] && ok "no storage or export policy grants users access to the files" || bad "policies found"

# 4. The exporter's calls work as service_role and keep original ids.
run=$(q "SET ROLE service_role; SELECT public.pd_export_start_run('sample', 2, 'fictionalco', 'test')")
[ -n "$run" ] && ok "run started" || bad "run started"
q "SET ROLE service_role; SELECT public.pd_export_upsert_records('$run'::uuid, '[
  {\"entity\":\"persons\",\"segment\":\"all\",\"id\":\"100\",\"archived\":false,\"deleted\":false,\"payload\":{\"id\":100,\"emails\":[{\"value\":\"a@example.invalid\"}]},\"sha256\":\"x\"},
  {\"entity\":\"persons\",\"segment\":\"all\",\"id\":\"101\",\"archived\":false,\"deleted\":false,\"payload\":{\"id\":101,\"emails\":[{\"value\":\"a@example.invalid\"}]},\"sha256\":\"y\"},
  {\"entity\":\"deals\",\"segment\":\"archived\",\"id\":\"60\",\"archived\":true,\"deleted\":false,\"payload\":{\"id\":60,\"person_id\":999},\"sha256\":\"z\"},
  {\"entity\":\"leads\",\"segment\":\"archived\",\"id\":\"l-9\",\"archived\":true,\"deleted\":false,\"payload\":{\"id\":\"l-9\",\"person_id\":100},\"sha256\":\"w\"}]'::jsonb)" >/dev/null
q "SET ROLE service_role; SELECT public.pd_export_upsert_records('$run'::uuid, '[{\"entity\":\"persons\",\"segment\":\"all\",\"id\":\"100\",\"archived\":false,\"deleted\":false,\"payload\":{\"id\":100,\"emails\":[{\"value\":\"A@example.invalid\"}]},\"sha256\":\"x\"}]'::jsonb)" >/dev/null
[ "$(q "SELECT count(*) FROM pd_export.records")" = 4 ] && ok "records upserted by original id (no duplicates on repeat)" || bad "records upserted by original id"
[ "$(q "SELECT times_seen FROM pd_export.records WHERE entity='persons' AND pipedrive_id='100'")" = 2 ] && ok "repeat sighting counted" || bad "repeat sighting counted"
q "SET ROLE service_role; SELECT public.pd_export_upsert_file('$run'::uuid, '{\"id\":3,\"name\":\"broken.pdf\",\"status\":\"failed\",\"declared_size\":9,\"person_id\":101,\"error\":\"HTTP 500\"}'::jsonb)" >/dev/null
q "SET ROLE service_role; SELECT public.pd_export_upsert_mail('$run'::uuid, '[{\"id\":902,\"thread_id\":301,\"body_status\":\"failed\",\"payload\":{}}]'::jsonb)" >/dev/null
q "SET ROLE service_role; SELECT public.pd_export_problem('$run'::uuid, '{\"kind\":\"download_failed\",\"entity\":\"files\",\"id\":\"3\",\"detail\":\"HTTP 500\"}'::jsonb)" >/dev/null
rec=$(q "SET ROLE service_role; SELECT public.pd_export_reconcile('$run'::uuid)::text")
echo "$rec" | grep -q '"download_failed"' && ok "reconcile reports problems" || bad "reconcile reports problems: $rec"
echo "$rec" | grep -q '"duplicate_person_emails": 1' && ok "reconcile counts duplicate emails" || bad "reconcile counts duplicate emails"
echo "$rec" | grep -q 'a@example.invalid' && bad "reconcile must not contain email addresses" || ok "reconcile contains no email addresses"
echo "$rec" | grep -q '"failed"' && ok "reconcile reports file and mail failures" || bad "reconcile reports failures"
echo "$rec" | grep -q '"deals_person_not_exported": 1' && ok "reconcile reports links to records not exported (deal 60 -> person 999)" || bad "reconcile reports missing links: $rec"

# 4b. Retention: a finished full export sets a delete-by date 90 days later.
full=$(q "SET ROLE service_role; SELECT public.pd_export_start_run('full', NULL, 'fictionalco', 'test')")
q "SET ROLE service_role; SELECT public.pd_export_finish_run('$full'::uuid, 'finished', '{\"excluded\":{\"mail_scope\":\"customer\"}}'::jsonb)" >/dev/null
[ "$(q "SELECT (public.pd_export_retention()->>'days_left')::int BETWEEN 89 AND 90")" = t ] && ok "retention: delete by 90 days after the full export" || bad "retention: $(q "SELECT public.pd_export_retention()")"
[ "$(q "SELECT retention_until IS NULL FROM pd_export.runs WHERE id='$run'")" = t ] && ok "sample runs do not start the clock" || bad "sample retention"
q "UPDATE pd_export.runs SET retention_until = now() - interval '1 day' WHERE id='$full'" >/dev/null
[ "$(q "SELECT public.pd_export_retention()->>'overdue'")" = true ] && ok "retention reports overdue" || bad "retention overdue"
[ "$(q "SET ROLE service_role; SELECT public.pd_export_reconcile('$full'::uuid)->'excluded_by_scope'->>'mail_scope'")" = customer ] && ok "reconcile shows what the scope left out" || bad "reconcile excluded_by_scope"

# 4c. Production guard on every run, not only at setup.
q "CREATE TABLE public.crm_contacts(id int)" >/dev/null
if q "SET ROLE service_role; SELECT public.pd_export_start_run('sample', 1, 'x', 'test')" >/dev/null 2>&1; then bad "start_run refuses a production-looking database"; else ok "start_run refuses a production-looking database"; fi
if psql -X -v ON_ERROR_STOP=1 -qtA -d "$db" -f "$here/teardown.sql" >/dev/null 2>&1; then bad "teardown refuses a production-looking database"; else ok "teardown refuses a production-looking database"; fi
q "DROP TABLE public.crm_contacts" >/dev/null

# 5. Teardown refuses while stored files remain, then removes everything.
psql -X -qtA -d "$db" -c "INSERT INTO storage.objects(bucket_id,name) VALUES ('pipedrive-export','files/1/a.pdf')" >/dev/null
if psql -X -v ON_ERROR_STOP=1 -qtA -d "$db" -f "$here/teardown.sql" >/dev/null 2>&1; then bad "teardown refuses while files remain"; else ok "teardown refuses while files remain"; fi
[ "$(q "SELECT count(*) FROM pg_namespace WHERE nspname='pd_export'")" = 1 ] && ok "refused teardown changed nothing" || bad "refused teardown changed nothing"
psql -X -qtA -d "$db" -c "DELETE FROM storage.objects WHERE bucket_id='pipedrive-export'" >/dev/null
psql -X -v ON_ERROR_STOP=1 -qtA -d "$db" -f "$here/teardown.sql" >/dev/null && ok "teardown runs once storage is empty" || bad "teardown runs once storage is empty"
[ "$(q "SELECT count(*) FROM pg_namespace WHERE nspname='pd_export'") $(q "SELECT count(*) FROM pg_proc WHERE proname LIKE 'pd_export_%'") $(q "SELECT count(*) FROM storage.buckets WHERE id='pipedrive-export'")" = "0 0 0" ] && ok "schema, functions and bucket removed" || bad "schema, functions and bucket removed"

echo "staging schema tests: $pass passed, $fail failed"
[ "$fail" = 0 ]
