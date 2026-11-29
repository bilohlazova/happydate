-- HD-PRIV-002c rollback (proposal; NOT a migration).
-- Reverts supabase/migrations/20261129160000_hd_priv_storage_cleanup_worker.sql only.
-- No user data is touched: the queue (HD-PRIV-002b) stays and the owner's own
-- session keeps draining it. Also undeploy or leave the Edge Function
-- `storage-cleanup-worker`: without the RPCs it can do nothing (claim fails).
-- Vault entries storage_cleanup_worker_url / storage_cleanup_worker_token may be
-- deleted afterwards from the dashboard (Vault) by the owner.
begin;
select cron.unschedule(jobname) from cron.job where jobname in ('happydate-storage-cleanup-worker', 'happydate-storage-cleanup-health');
drop function if exists private.check_storage_cleanup_health();
drop function if exists private.invoke_storage_cleanup_worker();
drop function if exists public.finish_storage_cleanup_batch(text, uuid[], uuid[], text);
drop function if exists public.claim_storage_cleanup_batch(text, integer);
drop function if exists private.storage_cleanup_worker_authorized(text);
delete from supabase_migrations.schema_migrations where version = '20261129160000';
commit;
