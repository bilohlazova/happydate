-- HD-PRIV-002c: server-side Storage cleanup worker (no owner session needed).
--
-- HD-PRIV-002b removes a deleted person's files from the owner's own session,
-- so files stayed in Storage until the owner came back. This adds a scheduled
-- worker that drains the same queue on the server:
--
--   pg_cron (every 10 min) -> private.invoke_storage_cleanup_worker()
--     -> pg_net POST to the Edge Function `storage-cleanup-worker`
--        (header x-storage-cleanup-token, value kept in Vault)
--     -> Edge Function (platform-injected service role) calls
--        claim_storage_cleanup_batch(token) / finish_storage_cleanup_batch(token)
--        and removes the exact queued paths from Storage.
--
-- Authorization: the claim/finish RPCs are executable by service_role only AND
-- require the worker token, compared against Vault. Both Vault entries
-- (storage_cleanup_worker_url, storage_cleanup_worker_token) are created per
-- environment outside source control; the token is generated inside the
-- database and never leaves it except in the worker request header.
--
-- Safety: the worker can only touch rows that delete_my_person_with_files
-- recorded (bucket allowlist, owner-folder path check, unique per object).
-- Rows get a 5-minute grace period so the owner's own session normally removes
-- them first; claims use the same 2-minute lease, SKIP LOCKED and the same
-- 5-attempt cap as the owner path, so both can run concurrently. Removing an
-- already-missing file is a no-op. Nothing here reads file content; results
-- and errors are counts and short codes only (no user ids, no paths).
--
-- Monitoring: a daily health job fails visibly (cron run status) when rows are
-- exhausted or stuck; its message carries counts only.

create or replace function private.storage_cleanup_worker_authorized(p_token text)
returns boolean
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_secret text;
begin
  if p_token is null or char_length(p_token) < 32 or char_length(p_token) > 256 then
    return false;
  end if;
  select decrypted_secret into v_secret
    from vault.decrypted_secrets
   where name = 'storage_cleanup_worker_token';
  if v_secret is null or char_length(v_secret) < 32 then
    return false;
  end if;
  -- Compare digests so the comparison does not depend on a common prefix.
  return extensions.digest(p_token, 'sha256') = extensions.digest(v_secret, 'sha256');
end;
$$;

revoke all on function private.storage_cleanup_worker_authorized(text) from public, anon, authenticated, service_role;

-- Claim up to p_limit queued files of any owner (lease 2 minutes).
create or replace function public.claim_storage_cleanup_batch(p_token text, p_limit integer default 50)
returns table (id uuid, bucket text, object_path text)
language plpgsql
security definer
set search_path = ''
as $$
#variable_conflict use_column
begin
  if not private.storage_cleanup_worker_authorized(p_token) then
    raise exception 'storage cleanup worker not authorized' using errcode = '42501';
  end if;
  return query
  with picked as (
    select q.id from public.storage_cleanup_queue q
     where q.attempts < 5
       and q.created_at < clock_timestamp() - interval '5 minutes'
       and (q.claimed_until is null or q.claimed_until < clock_timestamp())
     order by q.created_at
     limit least(greatest(coalesce(p_limit, 50), 1), 100)
     for update skip locked
  )
  update public.storage_cleanup_queue q
     set attempts = q.attempts + 1, claimed_until = clock_timestamp() + interval '2 minutes'
    from picked
   where q.id = picked.id
  returning q.id, q.bucket, q.object_path;
end;
$$;

-- Report the outcome of a worker claim: removed rows are deleted, failed rows
-- are released with a short error code. Only claimed rows can be finished.
create or replace function public.finish_storage_cleanup_batch(p_token text, p_removed uuid[], p_failed uuid[] default '{}', p_error text default null)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_removed integer;
  v_failed integer;
begin
  if not private.storage_cleanup_worker_authorized(p_token) then
    raise exception 'storage cleanup worker not authorized' using errcode = '42501';
  end if;
  if p_error is not null and p_error !~ '^[a-z_]{1,40}$' then
    raise exception 'invalid error code' using errcode = '22023';
  end if;
  if coalesce(cardinality(p_removed), 0) + coalesce(cardinality(p_failed), 0) > 200 then
    raise exception 'too many rows' using errcode = '22023';
  end if;
  delete from public.storage_cleanup_queue
   where id = any(coalesce(p_removed, '{}')) and claimed_until is not null;
  get diagnostics v_removed = row_count;
  update public.storage_cleanup_queue
     set claimed_until = null, last_error = coalesce(p_error, 'storage_failed')
   where id = any(coalesce(p_failed, '{}')) and claimed_until is not null;
  get diagnostics v_failed = row_count;
  return jsonb_build_object(
    'removed', v_removed,
    'failed', v_failed,
    'remaining', (select count(*) from public.storage_cleanup_queue where attempts < 5),
    'exhausted', (select count(*) from public.storage_cleanup_queue where attempts >= 5)
  );
end;
$$;

revoke all on function public.claim_storage_cleanup_batch(text, integer) from public, anon, authenticated, service_role;
revoke all on function public.finish_storage_cleanup_batch(text, uuid[], uuid[], text) from public, anon, authenticated, service_role;
grant execute on function public.claim_storage_cleanup_batch(text, integer) to service_role;
grant execute on function public.finish_storage_cleanup_batch(text, uuid[], uuid[], text) to service_role;

-- Called by pg_cron. Does nothing (and needs no configuration) while there is
-- no eligible row; with eligible rows and missing Vault entries it fails so the
-- cron run is visibly failed instead of silently skipping.
create or replace function private.invoke_storage_cleanup_worker()
returns bigint
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_url text;
  v_token text;
  v_request bigint;
begin
  if not exists (
    select 1 from public.storage_cleanup_queue q
     where q.attempts < 5
       and q.created_at < clock_timestamp() - interval '5 minutes'
       and (q.claimed_until is null or q.claimed_until < clock_timestamp())
  ) then
    return null;
  end if;
  select decrypted_secret into v_url from vault.decrypted_secrets where name = 'storage_cleanup_worker_url';
  select decrypted_secret into v_token from vault.decrypted_secrets where name = 'storage_cleanup_worker_token';
  if v_url is null or v_token is null or v_url !~ '^https://[a-z0-9.-]+/functions/v1/storage-cleanup-worker$' then
    raise exception using errcode = 'P0001', message = 'storage_cleanup_worker_configuration_missing';
  end if;
  select net.http_post(
    url := v_url,
    headers := jsonb_build_object('x-storage-cleanup-token', v_token, 'Content-Type', 'application/json'),
    body := '{}'::jsonb,
    timeout_milliseconds := 30000
  ) into v_request;
  return v_request;
end;
$$;

revoke all on function private.invoke_storage_cleanup_worker() from public, anon, authenticated, service_role;

-- Counts only. Fails the cron run when attention is needed.
create or replace function private.check_storage_cleanup_health()
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_pending integer;
  v_exhausted integer;
  v_stuck integer;
begin
  select count(*) filter (where attempts < 5),
         count(*) filter (where attempts >= 5),
         count(*) filter (where attempts < 5 and created_at < clock_timestamp() - interval '2 hours')
    into v_pending, v_exhausted, v_stuck
    from public.storage_cleanup_queue;
  if v_exhausted > 0 or v_stuck > 0 then
    raise exception using errcode = 'P0001',
      message = format('storage_cleanup_attention_needed exhausted=%s stuck=%s pending=%s', v_exhausted, v_stuck, v_pending);
  end if;
  return jsonb_build_object('pending', v_pending, 'exhausted', v_exhausted, 'stuck', v_stuck);
end;
$$;

revoke all on function private.check_storage_cleanup_health() from public, anon, authenticated, service_role;

do $block$
begin
  if not exists (select 1 from cron.job where jobname = 'happydate-storage-cleanup-worker') then
    perform cron.schedule(
      'happydate-storage-cleanup-worker',
      '*/10 * * * *',
      $cron$select private.invoke_storage_cleanup_worker();$cron$
    );
  end if;
  if not exists (select 1 from cron.job where jobname = 'happydate-storage-cleanup-health') then
    perform cron.schedule(
      'happydate-storage-cleanup-health',
      '41 4 * * *',
      $cron$select private.check_storage_cleanup_health();$cron$
    );
  end if;
end;
$block$;
