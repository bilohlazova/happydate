-- HD-PRIV-002b: recoverable Storage cleanup after person deletion.
--
-- Storage is not part of a database transaction. Deleting a person and recording
-- the exact files to remove now happen in ONE transaction
-- (delete_my_person_with_files): either both commit or neither does. Removing
-- the files afterwards is done by the owner's own session (Storage RLS limits
-- it to the owner's folder). A row is deleted only after its removal succeeded,
-- so a crash, a Storage outage or a lost acknowledgement leaves the row to be
-- retried. Retries are bounded, claims expire (restarted worker), concurrent
-- runs skip each other's rows, and removing an already missing file is a no-op.
-- Rows hold only bucket + path, never content; reporting is counts and codes.

create table public.storage_cleanup_queue (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  bucket text not null check (bucket in ('memory-images', 'memory-audio', 'person-symbols')),
  object_path text not null check (
    char_length(object_path) between 38 and 512
    and object_path ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/[^/\\?#]'
    and object_path !~ '(^|/)\.\.?(/|$)'
    and object_path !~ '//'
  ),
  reason text not null default 'person_deleted' check (reason in ('person_deleted')),
  attempts integer not null default 0 check (attempts between 0 and 5),
  last_error text check (last_error is null or last_error ~ '^[a-z_]{1,40}$'),
  claimed_until timestamptz,
  created_at timestamptz not null default now(),
  -- The path must be inside the owner's own folder.
  constraint storage_cleanup_queue_owner_folder check (left(object_path, 37) = user_id::text || '/'),
  constraint storage_cleanup_queue_unique_object unique (bucket, object_path)
);

comment on table public.storage_cleanup_queue is
  'HD-PRIV-002b: files of deleted people still to be removed from Storage by their owner. Bucket + path only.';

create index storage_cleanup_queue_user_idx on public.storage_cleanup_queue (user_id, created_at);

alter table public.storage_cleanup_queue enable row level security;
revoke all on table public.storage_cleanup_queue from public, anon, authenticated, service_role;
grant select on table public.storage_cleanup_queue to authenticated;
create policy "storage_cleanup_queue_select_own" on public.storage_cleanup_queue
  for select to authenticated using (user_id = (select auth.uid()));

-- Delete one of my people and record the exact files to remove, atomically.
-- p_files: [{"bucket": "...", "path": "..."}] collected from the person's own rows
-- by the client (the same owned-path filters the app already uses). Every path
-- must be in the caller's own folder; anything else rejects the whole call.
create or replace function public.delete_my_person_with_files(p_person_id uuid, p_files jsonb default '[]'::jsonb)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_user uuid := (select auth.uid());
  v_file jsonb;
  v_queued integer := 0;
  v_count integer;
begin
  if v_user is null then
    raise exception 'Authentication required' using errcode = '42501';
  end if;
  if p_files is null or jsonb_typeof(p_files) <> 'array' or jsonb_array_length(p_files) > 500 then
    raise exception 'invalid file list' using errcode = '22023';
  end if;
  -- Lock the person row first: concurrent deletes of the same person serialize here.
  perform 1 from public.people where id = p_person_id and user_id = v_user for update;
  if not found then
    return jsonb_build_object('deleted', false, 'queued', 0);
  end if;
  for v_file in select value from jsonb_array_elements(p_files) loop
    if jsonb_typeof(v_file) <> 'object' or jsonb_typeof(v_file -> 'bucket') <> 'string' or jsonb_typeof(v_file -> 'path') <> 'string'
       or left(v_file ->> 'path', 37) <> v_user::text || '/' then
      raise exception 'file outside the caller''s folder' using errcode = '42501';
    end if;
    insert into public.storage_cleanup_queue (user_id, bucket, object_path)
    values (v_user, v_file ->> 'bucket', v_file ->> 'path')
    on conflict (bucket, object_path) do nothing;
    get diagnostics v_count = row_count;
    v_queued := v_queued + v_count;
  end loop;
  delete from public.people where id = p_person_id and user_id = v_user;
  return jsonb_build_object('deleted', true, 'queued', v_queued);
end;
$$;

-- Claim up to p_limit of my pending files for removal (lease 2 minutes).
-- A row is retried at most 5 times; after that it stays for account deletion
-- (which removes the whole folder) and is reported as failed by count.
create or replace function public.claim_my_storage_cleanup(p_limit integer default 50)
returns table (id uuid, bucket text, object_path text)
language plpgsql
security definer
set search_path = ''
as $$
#variable_conflict use_column
declare
  v_user uuid := (select auth.uid());
begin
  if v_user is null then
    raise exception 'Authentication required' using errcode = '42501';
  end if;
  return query
  with picked as (
    select q.id from public.storage_cleanup_queue q
     where q.user_id = v_user and q.attempts < 5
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

-- Report the outcome of a claim. Removed rows are deleted; failed rows are
-- released with a short error code (never a path) so a later run retries them.
create or replace function public.finish_my_storage_cleanup(p_removed uuid[], p_failed uuid[] default '{}', p_error text default null)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_user uuid := (select auth.uid());
  v_removed integer;
  v_failed integer;
begin
  if v_user is null then
    raise exception 'Authentication required' using errcode = '42501';
  end if;
  if p_error is not null and p_error !~ '^[a-z_]{1,40}$' then
    raise exception 'invalid error code' using errcode = '22023';
  end if;
  delete from public.storage_cleanup_queue
   where user_id = v_user and id = any(coalesce(p_removed, '{}'));
  get diagnostics v_removed = row_count;
  update public.storage_cleanup_queue
     set claimed_until = null, last_error = coalesce(p_error, 'storage_failed')
   where user_id = v_user and id = any(coalesce(p_failed, '{}'));
  get diagnostics v_failed = row_count;
  return jsonb_build_object(
    'removed', v_removed,
    'failed', v_failed,
    'remaining', (select count(*) from public.storage_cleanup_queue where user_id = v_user and attempts < 5),
    'exhausted', (select count(*) from public.storage_cleanup_queue where user_id = v_user and attempts >= 5)
  );
end;
$$;

revoke all on function public.delete_my_person_with_files(uuid, jsonb) from public, anon, authenticated, service_role;
revoke all on function public.claim_my_storage_cleanup(integer) from public, anon, authenticated, service_role;
revoke all on function public.finish_my_storage_cleanup(uuid[], uuid[], text) from public, anon, authenticated, service_role;
grant execute on function public.delete_my_person_with_files(uuid, jsonb) to authenticated;
grant execute on function public.claim_my_storage_cleanup(integer) to authenticated;
grant execute on function public.finish_my_storage_cleanup(uuid[], uuid[], text) to authenticated;
