-- BMP Pipedrive export STAGING schema. Run ONLY in the separate staging Supabase project (never in production BMP).
-- Everything lives in the private schema pd_export. No table is reachable by anon or authenticated users; only the
-- service role (used by the exporter) and administrators connecting to the database can read it. Raw Pipedrive data
-- is kept exactly as received, with every original Pipedrive id. File contents go to the private storage bucket
-- "pipedrive-export" (created at the end of this file).
-- Safe to run twice. Undo everything with teardown.sql. Runs as one transaction: a refusal leaves nothing behind.

BEGIN;

-- Guard: refuse to run in a database that looks like production BMP (it has the website and CRM tables).
DO $$ BEGIN
  IF to_regclass('public.resales') IS NOT NULL OR to_regclass('public.crm_contacts') IS NOT NULL OR to_regclass('public.leads') IS NOT NULL THEN
    RAISE EXCEPTION 'This looks like the production BMP database (resales/crm_contacts/leads exist). The staging schema must only be created in the separate staging project.';
  END IF;
END $$;

CREATE SCHEMA IF NOT EXISTS pd_export;
REVOKE ALL ON SCHEMA pd_export FROM PUBLIC, anon, authenticated;
GRANT USAGE ON SCHEMA pd_export TO service_role;



CREATE TABLE IF NOT EXISTS pd_export.runs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  mode text NOT NULL CHECK (mode IN ('sample', 'full')),
  sample_size integer,
  started_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz,
  status text NOT NULL DEFAULT 'running' CHECK (status IN ('running', 'finished', 'failed', 'interrupted')),
  pipedrive_company text,
  exporter_version text NOT NULL,
  progress jsonb NOT NULL DEFAULT '{}'::jsonb,       -- resume points per entity/segment
  summary jsonb
);
-- Retention: a finished FULL export must be deleted at most 90 days later (README, Cleanup and retention).
ALTER TABLE pd_export.runs ADD COLUMN IF NOT EXISTS retention_until timestamptz;

-- One row per Pipedrive object, exactly as Pipedrive returned it. Re-fetching updates the same row.
CREATE TABLE IF NOT EXISTS pd_export.records (
  entity text NOT NULL,
  pipedrive_id text NOT NULL,
  segment text NOT NULL,                              -- which list it came from (e.g. leads:archived, deals:lost)
  archived boolean NOT NULL DEFAULT false,
  deleted boolean NOT NULL DEFAULT false,
  payload jsonb NOT NULL,
  payload_sha256 text NOT NULL,
  first_run_id uuid REFERENCES pd_export.runs (id),
  last_run_id uuid REFERENCES pd_export.runs (id),
  times_seen integer NOT NULL DEFAULT 1,              -- >1 within one run = returned by two lists (reported)
  fetched_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (entity, pipedrive_id)
);
CREATE INDEX IF NOT EXISTS records_segment_idx ON pd_export.records (entity, segment);

-- File contents (Pipedrive files, including email attachments). Bytes are in storage; this row proves them.
CREATE TABLE IF NOT EXISTS pd_export.files (
  pipedrive_file_id bigint PRIMARY KEY,
  file_name text,
  declared_size bigint,
  stored_size bigint,
  sha256 text,
  storage_path text,
  person_id bigint, org_id bigint, deal_id bigint, lead_id text, activity_id bigint, note_id bigint, mail_message_id bigint,
  status text NOT NULL CHECK (status IN ('stored', 'failed', 'skipped_remote_link', 'skipped_deleted')),
  error text,
  attempts integer NOT NULL DEFAULT 0,
  run_id uuid REFERENCES pd_export.runs (id),
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- Email: every message with body (when available), timestamps and its attachment list.
CREATE TABLE IF NOT EXISTS pd_export.mail_messages (
  pipedrive_message_id bigint PRIMARY KEY,
  thread_id bigint NOT NULL,
  mailbox_user_id bigint,                             -- whose synced mailbox it came from
  folder text,
  sent_at timestamptz,
  payload jsonb NOT NULL,
  body text,
  body_status text NOT NULL CHECK (body_status IN ('stored', 'empty', 'unavailable', 'failed')),
  has_attachments boolean NOT NULL DEFAULT false,
  attachment_file_ids bigint[] NOT NULL DEFAULT '{}',
  run_id uuid REFERENCES pd_export.runs (id),
  fetched_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS mail_messages_thread_idx ON pd_export.mail_messages (thread_id);

-- Anything that could not be read: never silently skipped.
CREATE TABLE IF NOT EXISTS pd_export.problems (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  run_id uuid REFERENCES pd_export.runs (id),
  kind text NOT NULL,                                 -- endpoint_unavailable, http_error, download_failed, size_mismatch, missing_link ...
  entity text, pipedrive_id text, segment text,
  http_status integer,
  detail text,                                        -- never contains tokens (the exporter redacts)
  at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE pd_export.runs ENABLE ROW LEVEL SECURITY;
ALTER TABLE pd_export.records ENABLE ROW LEVEL SECURITY;
ALTER TABLE pd_export.files ENABLE ROW LEVEL SECURITY;
ALTER TABLE pd_export.mail_messages ENABLE ROW LEVEL SECURITY;
ALTER TABLE pd_export.problems ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON ALL TABLES IN SCHEMA pd_export FROM PUBLIC, anon, authenticated;
REVOKE ALL ON ALL SEQUENCES IN SCHEMA pd_export FROM PUBLIC, anon, authenticated;
GRANT ALL ON ALL TABLES IN SCHEMA pd_export TO service_role;
GRANT ALL ON ALL SEQUENCES IN SCHEMA pd_export TO service_role;
ALTER DEFAULT PRIVILEGES IN SCHEMA pd_export REVOKE ALL ON TABLES FROM PUBLIC, anon, authenticated;

-- ---------- RPC entry points for the exporter (public schema, service_role only) ----------
CREATE OR REPLACE FUNCTION public.pd_export_start_run(p_mode text, p_sample integer, p_company text, p_version text)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path = pd_export AS $$
DECLARE id uuid;
BEGIN
  -- Second production guard, checked on every run (not only at setup).
  IF to_regclass('public.resales') IS NOT NULL OR to_regclass('public.crm_contacts') IS NOT NULL OR to_regclass('public.leads') IS NOT NULL THEN
    RAISE EXCEPTION 'Refusing: this looks like the production BMP database.';
  END IF;
  INSERT INTO pd_export.runs (mode, sample_size, pipedrive_company, exporter_version) VALUES (p_mode, p_sample, p_company, p_version) RETURNING runs.id INTO id;
  RETURN id;
END $$;

CREATE OR REPLACE FUNCTION public.pd_export_progress(p_run uuid, p_key text, p_value jsonb)
RETURNS void LANGUAGE sql SECURITY DEFINER SET search_path = pd_export AS $$
  UPDATE pd_export.runs SET progress = jsonb_set(progress, ARRAY[p_key], p_value, true) WHERE id = p_run $$;

CREATE OR REPLACE FUNCTION public.pd_export_finish_run(p_run uuid, p_status text, p_summary jsonb)
RETURNS void LANGUAGE sql SECURITY DEFINER SET search_path = pd_export AS $$
  UPDATE pd_export.runs SET status = p_status, finished_at = now(), summary = p_summary,
    retention_until = CASE WHEN mode = 'full' AND p_status = 'finished' THEN now() + interval '90 days' ELSE retention_until END WHERE id = p_run $$;

-- Retention status: the date by which everything must be deleted (90 days after the FIRST finished full export).
CREATE OR REPLACE FUNCTION public.pd_export_retention()
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pd_export AS $$
  SELECT jsonb_build_object(
    'first_full_export', (SELECT min(finished_at) FROM pd_export.runs WHERE mode = 'full' AND status = 'finished'),
    'delete_by', (SELECT min(retention_until) FROM pd_export.runs WHERE retention_until IS NOT NULL),
    'days_left', (SELECT floor(extract(epoch FROM min(retention_until) - now()) / 86400)::int FROM pd_export.runs WHERE retention_until IS NOT NULL),
    'overdue', coalesce((SELECT min(retention_until) < now() FROM pd_export.runs WHERE retention_until IS NOT NULL), false),
    'runs', (SELECT count(*) FROM pd_export.runs)) $$;

-- Upsert a page of records: rows = [{entity, id, segment, archived, deleted, payload, sha256}]
CREATE OR REPLACE FUNCTION public.pd_export_upsert_records(p_run uuid, p_rows jsonb)
RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET search_path = pd_export AS $$
DECLARE n integer;
BEGIN
  INSERT INTO pd_export.records AS r (entity, pipedrive_id, segment, archived, deleted, payload, payload_sha256, first_run_id, last_run_id)
  SELECT x->>'entity', x->>'id', x->>'segment', coalesce((x->>'archived')::boolean, false), coalesce((x->>'deleted')::boolean, false),
         x->'payload', x->>'sha256', p_run, p_run
  FROM jsonb_array_elements(p_rows) x
  ON CONFLICT (entity, pipedrive_id) DO UPDATE SET payload = excluded.payload, payload_sha256 = excluded.payload_sha256,
    archived = r.archived OR excluded.archived, deleted = r.deleted OR excluded.deleted,
    segment = CASE WHEN r.last_run_id = p_run AND r.segment <> excluded.segment THEN r.segment || '+' || excluded.segment ELSE excluded.segment END,
    times_seen = CASE WHEN r.last_run_id = p_run THEN r.times_seen + 1 ELSE 1 END, last_run_id = p_run, fetched_at = now();
  GET DIAGNOSTICS n = ROW_COUNT;
  RETURN n;
END $$;

CREATE OR REPLACE FUNCTION public.pd_export_upsert_file(p_run uuid, p jsonb)
RETURNS void LANGUAGE sql SECURITY DEFINER SET search_path = pd_export AS $$
  INSERT INTO pd_export.files AS f (pipedrive_file_id, file_name, declared_size, stored_size, sha256, storage_path, person_id, org_id, deal_id, lead_id,
    activity_id, note_id, mail_message_id, status, error, attempts, run_id)
  VALUES ((p->>'id')::bigint, p->>'name', (p->>'declared_size')::bigint, (p->>'stored_size')::bigint, p->>'sha256', p->>'storage_path',
    (p->>'person_id')::bigint, (p->>'org_id')::bigint, (p->>'deal_id')::bigint, p->>'lead_id', (p->>'activity_id')::bigint, (p->>'note_id')::bigint,
    (p->>'mail_message_id')::bigint, p->>'status', p->>'error', coalesce((p->>'attempts')::int, 1), p_run)
  ON CONFLICT (pipedrive_file_id) DO UPDATE SET stored_size = excluded.stored_size, sha256 = excluded.sha256, storage_path = excluded.storage_path,
    status = excluded.status, error = excluded.error, attempts = f.attempts + excluded.attempts, run_id = p_run, updated_at = now() $$;

CREATE OR REPLACE FUNCTION public.pd_export_upsert_mail(p_run uuid, p_rows jsonb)
RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET search_path = pd_export AS $$
DECLARE n integer;
BEGIN
  INSERT INTO pd_export.mail_messages AS m (pipedrive_message_id, thread_id, mailbox_user_id, folder, sent_at, payload, body, body_status,
    has_attachments, attachment_file_ids, run_id)
  SELECT (x->>'id')::bigint, (x->>'thread_id')::bigint, (x->>'mailbox_user_id')::bigint, x->>'folder', (x->>'sent_at')::timestamptz, x->'payload',
    x->>'body', x->>'body_status', coalesce((x->>'has_attachments')::boolean, false),
    coalesce(ARRAY(SELECT jsonb_array_elements_text(x->'attachment_file_ids')::bigint), '{}'), p_run
  FROM jsonb_array_elements(p_rows) x
  ON CONFLICT (pipedrive_message_id) DO UPDATE SET payload = excluded.payload, body = coalesce(excluded.body, m.body),
    body_status = CASE WHEN excluded.body_status = 'stored' OR m.body_status <> 'stored' THEN excluded.body_status ELSE m.body_status END,
    attachment_file_ids = excluded.attachment_file_ids, run_id = p_run, fetched_at = now();
  GET DIAGNOSTICS n = ROW_COUNT;
  RETURN n;
END $$;

CREATE OR REPLACE FUNCTION public.pd_export_problem(p_run uuid, p jsonb)
RETURNS void LANGUAGE sql SECURITY DEFINER SET search_path = pd_export AS $$
  INSERT INTO pd_export.problems (run_id, kind, entity, pipedrive_id, segment, http_status, detail)
  VALUES (p_run, p->>'kind', p->>'entity', p->>'id', p->>'segment', (p->>'http_status')::int, left(p->>'detail', 1000)) $$;

-- Reconciliation: counts and every gap, by run. Returns JSON (no names, emails or phone numbers).
CREATE OR REPLACE FUNCTION public.pd_export_reconcile(p_run uuid)
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pd_export AS $$
  WITH rec AS (SELECT * FROM pd_export.records WHERE last_run_id = p_run)
  SELECT jsonb_build_object(
    'run', (SELECT to_jsonb(r) - 'progress' - 'summary' FROM pd_export.runs r WHERE id = p_run),
    'excluded_by_scope', (SELECT summary->'excluded' FROM pd_export.runs WHERE id = p_run),
    'retention', public.pd_export_retention(),
    'records_by_entity', (SELECT jsonb_object_agg(entity, j) FROM (SELECT entity, jsonb_build_object('total', count(*),
        'archived', count(*) FILTER (WHERE archived), 'deleted', count(*) FILTER (WHERE deleted),
        'returned_by_two_lists', count(*) FILTER (WHERE times_seen > 1)) j FROM rec GROUP BY entity) x),
    'records_by_segment', (SELECT jsonb_object_agg(entity || ':' || segment, n) FROM (SELECT entity, segment, count(*) n FROM rec GROUP BY 1, 2) x),
    'links_missing', jsonb_build_object(
      'deals_person_not_exported', (SELECT count(*) FROM rec d WHERE d.entity = 'deals' AND nullif(d.payload->>'person_id', '') IS NOT NULL
         AND NOT EXISTS (SELECT 1 FROM rec p WHERE p.entity = 'persons' AND p.pipedrive_id = d.payload->>'person_id')),
      'leads_person_not_exported', (SELECT count(*) FROM rec l WHERE l.entity = 'leads' AND nullif(l.payload->>'person_id', '') IS NOT NULL
         AND NOT EXISTS (SELECT 1 FROM rec p WHERE p.entity = 'persons' AND p.pipedrive_id = l.payload->>'person_id')),
      'activities_lead_not_exported', (SELECT count(*) FROM rec a WHERE a.entity = 'activities' AND nullif(a.payload->>'lead_id', '') IS NOT NULL
         AND NOT EXISTS (SELECT 1 FROM rec l WHERE l.entity = 'leads' AND l.pipedrive_id = a.payload->>'lead_id')),
      'activities_deal_not_exported', (SELECT count(*) FROM rec a WHERE a.entity = 'activities' AND nullif(a.payload->>'deal_id', '') IS NOT NULL
         AND NOT EXISTS (SELECT 1 FROM rec d WHERE d.entity = 'deals' AND d.pipedrive_id = a.payload->>'deal_id')),
      'activities_without_any_link', (SELECT count(*) FROM rec a WHERE a.entity = 'activities' AND coalesce(a.payload->>'person_id', a.payload->>'deal_id',
         a.payload->>'lead_id', a.payload->>'org_id') IS NULL),
      'notes_lead_not_exported', (SELECT count(*) FROM rec n WHERE n.entity = 'notes' AND nullif(n.payload->>'lead_id', '') IS NOT NULL
         AND NOT EXISTS (SELECT 1 FROM rec l WHERE l.entity = 'leads' AND l.pipedrive_id = n.payload->>'lead_id'))),
    'files', (SELECT jsonb_build_object('listed', count(*), 'stored', count(*) FILTER (WHERE status = 'stored'),
        'failed', count(*) FILTER (WHERE status = 'failed'), 'remote_links_not_downloadable', count(*) FILTER (WHERE status = 'skipped_remote_link'),
        'deleted_in_pipedrive', count(*) FILTER (WHERE status = 'skipped_deleted'),
        'size_mismatch', count(*) FILTER (WHERE status = 'stored' AND declared_size IS NOT NULL AND stored_size <> declared_size),
        'bytes_stored', coalesce(sum(stored_size) FILTER (WHERE status = 'stored'), 0),
        'email_attachments', count(*) FILTER (WHERE mail_message_id IS NOT NULL)) FROM pd_export.files WHERE run_id = p_run),
    'mail', (SELECT jsonb_build_object('messages', count(*), 'threads', count(DISTINCT thread_id), 'mailboxes', count(DISTINCT mailbox_user_id),
        'bodies_stored', count(*) FILTER (WHERE body_status = 'stored'), 'bodies_unavailable', count(*) FILTER (WHERE body_status IN ('unavailable', 'failed')),
        'with_attachments', count(*) FILTER (WHERE has_attachments),
        'attachments_missing', count(*) FILTER (WHERE has_attachments AND cardinality(attachment_file_ids) = 0),
        'attachments_not_stored', (SELECT count(*) FROM pd_export.mail_messages m2, unnest(m2.attachment_file_ids) fid
           WHERE m2.run_id = p_run AND NOT EXISTS (SELECT 1 FROM pd_export.files f WHERE f.pipedrive_file_id = fid AND f.status = 'stored')),
        'oldest', min(sent_at), 'newest', max(sent_at)) FROM pd_export.mail_messages WHERE run_id = p_run),
    'problems', (SELECT coalesce(jsonb_object_agg(kind, n), '{}') FROM (SELECT kind, count(*) n FROM pd_export.problems WHERE run_id = p_run GROUP BY 1) x),
    'duplicate_person_emails', (SELECT count(*) FROM (SELECT lower(e->>'value') v FROM rec p, jsonb_array_elements(coalesce(p.payload->'emails', '[]')) e
        WHERE p.entity = 'persons' AND coalesce(e->>'value', '') <> '' GROUP BY 1 HAVING count(DISTINCT p.pipedrive_id) > 1) d)) $$;

DO $$
DECLARE f text;
BEGIN
  FOREACH f IN ARRAY ARRAY['pd_export_start_run(text,integer,text,text)', 'pd_export_progress(uuid,text,jsonb)', 'pd_export_finish_run(uuid,text,jsonb)',
    'pd_export_upsert_records(uuid,jsonb)', 'pd_export_upsert_file(uuid,jsonb)', 'pd_export_upsert_mail(uuid,jsonb)', 'pd_export_problem(uuid,jsonb)',
    'pd_export_reconcile(uuid)', 'pd_export_retention()'] LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION public.%s FROM PUBLIC, anon, authenticated', f);
    EXECUTE format('GRANT EXECUTE ON FUNCTION public.%s TO service_role', f);
  END LOOP;
END $$;

-- Private bucket for file contents (Supabase Storage). Not public; no storage policy grants access to users,
-- so only the service role (exporter) and administrators in the dashboard can read the files.
DO $$ BEGIN
  IF to_regclass('storage.buckets') IS NOT NULL THEN
    INSERT INTO storage.buckets (id, name, public) VALUES ('pipedrive-export', 'pipedrive-export', false) ON CONFLICT (id) DO UPDATE SET public = false;
  END IF;
END $$;

COMMIT;
