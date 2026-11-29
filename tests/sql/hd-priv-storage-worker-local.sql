-- HD-PRIV-002c local SQL acceptance tests for the server Storage cleanup worker (synthetic data only).
-- Run after tests/sql/replay-local.sh. Uses a local stand-in for vault.decrypted_secrets.
\set ON_ERROR_STOP 1
\set A '00000000-0000-0000-0000-0000000000a1'
\set B '00000000-0000-0000-0000-0000000000a2'
create temp table results(name text, ok boolean, detail text);
grant all on results to authenticated, anon, service_role;
create or replace function pg_temp.expect_error(sql text, name text, code text default null) returns void language plpgsql as $$
begin
  begin execute sql; insert into results values (name, false, 'no error');
  exception when others then insert into results values (name, code is null or sqlstate = code, sqlstate || ' ' || left(sqlerrm, 60)); end;
end $$;
grant execute on function pg_temp.expect_error(text, text, text) to authenticated, anon, service_role;

create schema if not exists vault;
create table if not exists vault.decrypted_secrets(name text primary key, decrypted_secret text);
grant usage on schema vault to postgres;

insert into auth.users(id) values (:'A'), (:'B');
\set T 'local-worker-token-0123456789abcdef0123456789abcdef'

-- No eligible rows: invoke is a no-op even without configuration.
insert into results select 'invoke with empty queue is a no-op without config', private.invoke_storage_cleanup_worker() is null, null;

insert into public.storage_cleanup_queue(user_id, bucket, object_path, created_at) values
  (:'A', 'memory-images', :'A' || '/old-1.jpg', now() - interval '1 hour'),
  (:'A', 'person-symbols', :'A' || '/old-2.png', now() - interval '1 hour'),
  (:'B', 'memory-audio', :'B' || '/old-3.m4a', now() - interval '1 hour'),
  (:'A', 'memory-images', :'A' || '/fresh.jpg', now());

select pg_temp.expect_error('select private.invoke_storage_cleanup_worker()', 'eligible rows + missing config fails visibly', 'P0001');

-- Grants: only service_role may execute the batch RPCs; private helpers are not callable.
set role anon;
select pg_temp.expect_error($$select * from public.claim_storage_cleanup_batch('local-worker-token-0123456789abcdef0123456789abcdef', 10)$$, 'anon cannot claim', '42501');
reset role;
set role authenticated; select set_config('request.jwt.claim.sub', :'A', false) is not null;
select pg_temp.expect_error($$select * from public.claim_storage_cleanup_batch('local-worker-token-0123456789abcdef0123456789abcdef', 10)$$, 'authenticated cannot claim', '42501');
select pg_temp.expect_error($$select public.finish_storage_cleanup_batch('local-worker-token-0123456789abcdef0123456789abcdef', '{}', '{}', null)$$, 'authenticated cannot finish', '42501');
select pg_temp.expect_error($$select private.check_storage_cleanup_health()$$, 'authenticated cannot read health', '42501');
reset role;

set role service_role;
select pg_temp.expect_error($$select * from public.claim_storage_cleanup_batch('local-worker-token-0123456789abcdef0123456789abcdef', 10)$$, 'service_role without configured token is rejected', '42501');
reset role;
insert into vault.decrypted_secrets values ('storage_cleanup_worker_token', :'T'), ('storage_cleanup_worker_url', 'https://example.supabase.co/functions/v1/storage-cleanup-worker');
set role service_role;
select pg_temp.expect_error($$select * from public.claim_storage_cleanup_batch('wrong-token-0123456789abcdef0123456789abcdef00', 10)$$, 'service_role with wrong token is rejected', '42501');
select pg_temp.expect_error($$select * from public.claim_storage_cleanup_batch(null, 10)$$, 'null token is rejected', '42501');
create temp table claimed as select * from public.claim_storage_cleanup_batch(:'T', 10);
reset role;
insert into results select 'claims old rows of all owners, skips rows inside grace period', (select count(*) from claimed) = 3 and not exists (select 1 from claimed where object_path like '%fresh%'), (select count(*)::text from claimed);
insert into results select 'claim sets lease and counts attempt', (select bool_and(attempts = 1 and claimed_until > now()) from public.storage_cleanup_queue where id in (select id from claimed)), null;
set role service_role;
insert into results select 'leased rows are not claimed twice', (select count(*) from public.claim_storage_cleanup_batch(:'T', 10)) = 0, null;
select pg_temp.expect_error($$select public.finish_storage_cleanup_batch('local-worker-token-0123456789abcdef0123456789abcdef', '{}', '{}', 'Bad Code!')$$, 'error code is validated', '22023');
create temp table fin as select public.finish_storage_cleanup_batch(:'T',
  array(select id from claimed where bucket <> 'memory-audio'), array(select id from claimed where bucket = 'memory-audio'), 'storage_failed') r;
reset role;
insert into results select 'finish deletes removed rows, releases failed ones', (select (r->>'removed')::int = 2 and (r->>'failed')::int = 1 from fin) and (select count(*) from public.storage_cleanup_queue) = 2, (select r::text from fin);
insert into results select 'failed row keeps short code only, lease cleared', (select last_error = 'storage_failed' and claimed_until is null from public.storage_cleanup_queue where bucket = 'memory-audio'), null;
-- An unclaimed row cannot be finished (no deleting rows the worker did not lease).
select id as fresh_id from public.storage_cleanup_queue where object_path like '%fresh%' \gset
set role service_role;
create temp table fin2 as select public.finish_storage_cleanup_batch(:'T', array[:'fresh_id'::uuid], '{}', null) r;
reset role;
insert into results select 'unclaimed rows cannot be finished', (select (r->>'removed')::int = 0 from fin2) and exists (select 1 from public.storage_cleanup_queue where object_path like '%fresh%'), null;

-- With config and eligible rows, invoke posts (pg_net stub returns 0).
update public.storage_cleanup_queue set created_at = now() - interval '1 hour';
insert into results select 'invoke posts when configured and rows are eligible', private.invoke_storage_cleanup_worker() = 0, null;
update vault.decrypted_secrets set decrypted_secret = 'https://evil.example.com/collect' where name = 'storage_cleanup_worker_url';
select pg_temp.expect_error('select private.invoke_storage_cleanup_worker()', 'invoke refuses a URL that is not the worker function', 'P0001');

-- Health: fails with counts only when rows are exhausted or stuck.
insert into results select 'health ok when nothing exhausted or stuck', (private.check_storage_cleanup_health() ->> 'pending')::int = 2, null;
update public.storage_cleanup_queue set attempts = 5 where bucket = 'memory-audio';
do $$ begin
  perform private.check_storage_cleanup_health();
  insert into results values ('health fails when rows are exhausted', false, 'no error');
exception when others then
  insert into results values ('health fails when rows are exhausted', sqlerrm ~ '^storage_cleanup_attention_needed exhausted=1 stuck=0 pending=1$', sqlerrm);
end $$;
insert into results select 'exhausted rows are never claimed', not exists (select 1 from public.claim_storage_cleanup_batch(:'T', 10) where bucket = 'memory-audio'), null;
insert into results select 'cron jobs scheduled', (select count(*) from cron.job where jobname in ('happydate-storage-cleanup-worker', 'happydate-storage-cleanup-health')) = 2, null;

select (case when ok then 'PASS' else 'FAIL' end) || '  ' || name || coalesce('  [' || left(detail, 90) || ']', '') from results;
select 'TOTAL ' || count(*) || ' PASS ' || count(*) filter (where ok) || ' FAIL ' || count(*) filter (where not ok) from results;
