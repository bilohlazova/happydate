\set ON_ERROR_STOP 1
\set A '00000000-0000-0000-0000-0000000000a1'
\set B '00000000-0000-0000-0000-0000000000a2'
insert into auth.users(id) values (:'A'), (:'B');
insert into public.people(id, user_id, name) values
  ('00000000-0000-0000-0000-0000000000c1', :'A', 'Synthetic One'),
  ('00000000-0000-0000-0000-0000000000c2', :'A', 'Synthetic Two'),
  ('00000000-0000-0000-0000-0000000000d1', :'B', 'Other User Person');
insert into public.events(id, user_id, title, date, person_id, recurrence_rule, category) values
  ('00000000-0000-0000-0000-0000000000e1', :'A', 'Synthetic birthday', '2027-03-04', '00000000-0000-0000-0000-0000000000c1', 'yearly', 'birthday'),
  ('00000000-0000-0000-0000-0000000000e2', :'B', 'Other event', '2027-03-04', '00000000-0000-0000-0000-0000000000d1', 'none', 'birthday');
insert into public.happy_chat_turns(id, user_id, person_id, scope, user_message, happy_response, behavior_version) values
  ('00000000-0000-0000-0000-0000000000f1', :'A', '00000000-0000-0000-0000-0000000000c1', 'global', 'synthetic budget 200 PLN', 'ok', 'test'),
  ('00000000-0000-0000-0000-0000000000f2', :'A', '00000000-0000-0000-0000-0000000000c2', 'global', 'synthetic', 'ok', 'test'),
  ('00000000-0000-0000-0000-0000000000f3', :'B', '00000000-0000-0000-0000-0000000000d1', 'global', 'other', 'ok', 'test'),
  ('00000000-0000-0000-0000-0000000000f4', :'A', '00000000-0000-0000-0000-0000000000c1', 'global', 'synthetic forget budget', 'ok', 'test'),
  ('00000000-0000-0000-0000-0000000000f5', :'A', '00000000-0000-0000-0000-0000000000c1', 'global', 'synthetic forget christmas', 'ok', 'test');
create temp table results(name text, ok boolean, detail text);
grant all on results to authenticated, anon;

create or replace function pg_temp.expect_error(sql text, name text) returns void language plpgsql as $$
begin
  begin execute sql; insert into results values (name, false, 'no error');
  exception when others then insert into results values (name, true, sqlstate || ' ' || sqlerrm); end;
end $$;

grant execute on function pg_temp.expect_error(text, text) to authenticated, anon;
-- as user A
set role authenticated;
select set_config('request.jwt.claim.sub', :'A', false);

select public.record_happy_gift_budget('00000000-0000-0000-0000-0000000000c1','gift_page','explicit_scope', now() - interval '2 days', 150, null, 'pln', 'birthday', '00000000-0000-0000-0000-0000000000e1', '2027-03-04', null, '11111111-1111-1111-1111-111111111111') as page_id \gset
insert into results select 'page budget recorded active, currency upper', status = 'active' and currency = 'PLN' and valid_until = '2027-03-18', status from public.happy_gift_budgets where id = :'page_id';
select public.record_happy_gift_budget('00000000-0000-0000-0000-0000000000c1','gift_page','explicit_scope', now() - interval '2 days', 150, null, 'PLN', 'birthday', '00000000-0000-0000-0000-0000000000e1', '2027-03-04', null, '11111111-1111-1111-1111-111111111111') as retry_id \gset
insert into results values ('idempotent retry returns same id', :'page_id' = :'retry_id', :'retry_id');
select public.record_happy_gift_budget('00000000-0000-0000-0000-0000000000c1','chat_message','named_in_message', now() - interval '1 day', 200, null, 'PLN', 'birthday', '00000000-0000-0000-0000-0000000000e1', '2027-03-04', '00000000-0000-0000-0000-0000000000f1', null) as chat_id \gset
insert into results select 'newer chat budget replaces page budget (page row deleted, no hidden copy)', not exists (select 1 from public.happy_gift_budgets where id = :'page_id') and (select status from public.happy_gift_budgets where id = :'chat_id') = 'active', null;
-- late (older) statement does not replace the newer active one
select coalesce(public.record_happy_gift_budget('00000000-0000-0000-0000-0000000000c1','gift_page','explicit_scope', now() - interval '10 days', 90, null, 'PLN', 'birthday', '00000000-0000-0000-0000-0000000000e1', '2027-03-04', null, '22222222-2222-2222-2222-222222222222')::text, 'none') as late_id \gset
insert into results select 'late older statement is not stored; active unchanged', :'late_id' = 'none' and (select status from public.happy_gift_budgets where id = :'chat_id') = 'active', :'late_id';
-- different scopes do not mix
select public.record_happy_gift_budget('00000000-0000-0000-0000-0000000000c1','gift_page','explicit_scope', now(), 400, 100, 'EUR', 'christmas', null, null, null, '33333333-3333-3333-3333-333333333333') as xmas_id \gset
select public.record_happy_gift_budget('00000000-0000-0000-0000-0000000000c2','gift_page','explicit_scope', now(), 50, null, 'PLN', 'birthday', null, null, null, '44444444-4444-4444-4444-444444444444') as other_person_id \gset
insert into results select 'one active row per person+scope; other scopes/persons untouched', count(*) = 3, string_agg(scope_key, ',') from public.happy_gift_budgets where status = 'active';
-- tombstone
select public.record_happy_gift_budget('00000000-0000-0000-0000-0000000000c1','chat_message','named_in_message', now(), null, null, null, 'birthday', '00000000-0000-0000-0000-0000000000e1', '2027-03-04', '00000000-0000-0000-0000-0000000000f4', null) as clear_id \gset
insert into results select 'forget writes tombstone without amount; chat row kept superseded for dedupe', (select status = 'cleared' and amount_max is null and currency is null from public.happy_gift_budgets where id = :'clear_id') and (select status from public.happy_gift_budgets where id = :'chat_id') = 'superseded', null;
select coalesce(public.record_happy_gift_budget('00000000-0000-0000-0000-0000000000c1','gift_page','explicit_scope', clock_timestamp(), 75, null, 'PLN', 'christmas', null, null, null, '55555555-5555-5555-5555-555555555555')::text, 'none') as xmas2_id \gset
select public.record_happy_gift_budget('00000000-0000-0000-0000-0000000000c1','chat_message','named_in_message', clock_timestamp(), null, null, null, 'christmas', null, null, '00000000-0000-0000-0000-0000000000f5', null) as xclear_id \gset
insert into results select 'occasion forget hard-deletes older page answers of that occasion', (select count(*) from public.happy_gift_budgets where occasion = 'christmas' and status <> 'cleared') = 0 and :'xmas2_id' <> 'none' and exists (select 1 from public.happy_gift_budgets where id = :'xclear_id' and status = 'cleared'), null;
insert into results select 'other person untouched by forget', exists (select 1 from public.happy_gift_budgets where id = :'other_person_id' and status = 'active'), null;

-- ownership checks
select pg_temp.expect_error($q$select public.record_happy_gift_budget('00000000-0000-0000-0000-0000000000d1','gift_page','explicit_scope', now(), 10, null, 'PLN', null, null, null, null, gen_random_uuid())$q$, 'foreign person rejected');
select pg_temp.expect_error($q$select public.record_happy_gift_budget('00000000-0000-0000-0000-0000000000c1','gift_page','explicit_scope', now(), 10, null, 'PLN', null, '00000000-0000-0000-0000-0000000000e2', null, null, gen_random_uuid())$q$, 'foreign event rejected');
select pg_temp.expect_error($q$select public.record_happy_gift_budget('00000000-0000-0000-0000-0000000000c2','gift_page','explicit_scope', now(), 10, null, 'PLN', null, '00000000-0000-0000-0000-0000000000e1', null, null, gen_random_uuid())$q$, 'event of another own person rejected');
select pg_temp.expect_error($q$select public.record_happy_gift_budget('00000000-0000-0000-0000-0000000000c1','chat_message','named_in_message', now(), 10, null, 'PLN', null, null, null, '00000000-0000-0000-0000-0000000000f3', null)$q$, 'foreign source turn rejected');
select pg_temp.expect_error($q$select public.record_happy_gift_budget('00000000-0000-0000-0000-0000000000c1','chat_message','named_in_message', now(), 10, null, 'PLN', null, null, null, '00000000-0000-0000-0000-0000000000f2', null)$q$, 'turn of another own person rejected');
select pg_temp.expect_error($q$select public.record_happy_gift_budget('00000000-0000-0000-0000-0000000000c1','gift_page','follow_up', now(), 10, null, 'PLN', null, null, null, null, gen_random_uuid())$q$, 'gift page must be explicit scope');
select pg_temp.expect_error($q$select public.record_happy_gift_budget('00000000-0000-0000-0000-0000000000c1','gift_page','explicit_scope', now(), 10, 20, 'PLN', null, null, null, null, gen_random_uuid())$q$, 'min >= max rejected');
select pg_temp.expect_error($q$select public.record_happy_gift_budget('00000000-0000-0000-0000-0000000000c1','gift_page','explicit_scope', now(), 10, null, 'zloty', null, null, null, null, gen_random_uuid())$q$, 'bad currency rejected');
select pg_temp.expect_error($q$select public.record_happy_gift_budget('00000000-0000-0000-0000-0000000000c1','gift_page','explicit_scope', now() + interval '1 day', 10, null, 'PLN', null, null, null, null, gen_random_uuid())$q$, 'future stated_at rejected');
select pg_temp.expect_error($q$insert into public.happy_gift_budgets(user_id, person_id, amount_max, source_type, source_request_id, person_attribution, stated_at) values ('00000000-0000-0000-0000-0000000000a1','00000000-0000-0000-0000-0000000000c1', 5, 'gift_page', gen_random_uuid(), 'explicit_scope', now())$q$, 'direct INSERT denied to authenticated');
select pg_temp.expect_error($q$update public.happy_gift_budgets set amount_max = 1$q$, 'direct UPDATE denied to authenticated');
select pg_temp.expect_error($q$delete from public.happy_gift_budgets$q$, 'direct DELETE denied to authenticated (forget = tombstone RPC)');

-- as user B: isolation
reset role;
select count(*) as before_b from public.happy_gift_budgets \gset
set role authenticated;
select set_config('request.jwt.claim.sub', :'B', false);
insert into results select 'user B sees none of A rows', count(*) = 0, count(*)::text from public.happy_gift_budgets;
select pg_temp.expect_error($q$delete from public.happy_gift_budgets$q$, 'user B cannot delete');
reset role;
insert into results select 'user B delete removed nothing of A', count(*) = :before_b and :before_b = 4, count(*)::text || '/' || :before_b from public.happy_gift_budgets;

-- anon
set role anon;
select pg_temp.expect_error($q$select * from public.happy_gift_budgets$q$, 'anon cannot read');
select pg_temp.expect_error($q$select public.record_happy_gift_budget('00000000-0000-0000-0000-0000000000c1','gift_page','explicit_scope', now(), 10, null, 'PLN', null, null, null, null, gen_random_uuid())$q$, 'anon cannot execute RPC');
reset role;
set role authenticated;
select set_config('request.jwt.claim.sub', '', false);
select pg_temp.expect_error($q$select public.record_happy_gift_budget('00000000-0000-0000-0000-0000000000c1','gift_page','explicit_scope', now(), 10, null, 'PLN', null, null, null, null, gen_random_uuid())$q$, 'no auth.uid rejected');
reset role;

-- cascades
delete from public.happy_chat_turns where id = '00000000-0000-0000-0000-0000000000f1';
insert into results select 'deleting the source chat turn deletes its budget', not exists (select 1 from public.happy_gift_budgets where id = :'chat_id'), null;
delete from public.events where id = '00000000-0000-0000-0000-0000000000e1';
insert into results select 'deleting the event deletes event-scoped budgets', not exists (select 1 from public.happy_gift_budgets where event_id is not null), (select count(*)::text from public.happy_gift_budgets);
delete from public.people where id = '00000000-0000-0000-0000-0000000000c1';
insert into results select 'deleting the person deletes all their budgets', not exists (select 1 from public.happy_gift_budgets where person_id = '00000000-0000-0000-0000-0000000000c1'), null;
delete from auth.users where id = :'A';
insert into results select 'deleting the account deletes everything', not exists (select 1 from public.happy_gift_budgets), null;

select (case when ok then 'PASS' else 'FAIL' end) || '  ' || name || coalesce('  [' || left(detail, 70) || ']', '') from results;
select 'TOTAL ' || count(*) || ' PASS ' || count(*) filter (where ok) || ' FAIL ' || count(*) filter (where not ok) from results;
