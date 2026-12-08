-- Removes the Pipedrive export from the STAGING project: tables, functions and the private bucket's row.
-- Storage objects must be emptied first (README, "Cleanup"). One transaction: a refusal changes nothing.
-- Never run in production BMP (the same guard as schema.sql applies).
BEGIN;
DO $$ BEGIN
  IF to_regclass('public.resales') IS NOT NULL OR to_regclass('public.crm_contacts') IS NOT NULL OR to_regclass('public.leads') IS NOT NULL THEN
    RAISE EXCEPTION 'Refusing: this looks like the production BMP database.';
  END IF;
  IF to_regclass('storage.objects') IS NOT NULL AND EXISTS (SELECT 1 FROM storage.objects WHERE bucket_id = 'pipedrive-export') THEN
    RAISE EXCEPTION 'The pipedrive-export bucket still holds files. Empty it first (README, Cleanup), then run this again.';
  END IF;
END $$;
DROP FUNCTION IF EXISTS public.pd_export_start_run(text, integer, text, text), public.pd_export_progress(uuid, text, jsonb),
  public.pd_export_finish_run(uuid, text, jsonb), public.pd_export_upsert_records(uuid, jsonb), public.pd_export_upsert_file(uuid, jsonb),
  public.pd_export_upsert_mail(uuid, jsonb), public.pd_export_problem(uuid, jsonb), public.pd_export_reconcile(uuid), public.pd_export_retention();
DROP SCHEMA IF EXISTS pd_export CASCADE;
DO $$ BEGIN
  IF to_regclass('storage.buckets') IS NOT NULL THEN DELETE FROM storage.buckets WHERE id = 'pipedrive-export'; END IF;
END $$;
COMMIT;
