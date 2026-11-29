-- HD-PRIV-001 / HD-PRIV-002 local SQL acceptance tests (synthetic data only).
-- Run after tests/sql/replay-local.sh on a database with every migration applied.
\set ON_ERROR_STOP 1
\set A '00000000-0000-0000-0000-0000000000a1'
\set B '00000000-0000-0000-0000-0000000000a2'
\set PA '00000000-0000-0000-0000-0000000000c1'
\set PB '00000000-0000-0000-0000-0000000000c2'
\set PX '00000000-0000-0000-0000-0000000000d1'
create temp table results(name text, ok boolean, detail text);
grant all on results to authenticated, anon, service_role;
create or replace function pg_temp.expect_error(sql text, name text, code text default null) returns void language plpgsql as $$
begin
  begin execute sql; insert into results values (name, false, 'no error');
  exception when others then insert into results values (name, code is null or sqlstate = code, sqlstate || ' ' || left(sqlerrm, 60)); end;
end $$;
grant execute on function pg_temp.expect_error(text, text, text) to authenticated, anon, service_role;

insert into auth.users(id) values (:'A'), (:'B');
insert into public.people(id, user_id, name) values (:'PA', :'A', 'Synthetic A'), (:'PB', :'A', 'Synthetic B'), (:'PX', :'B', 'Other user person');

create or replace function pg_temp.seed(p_user uuid, p_person uuid, p_tag text, p_gen bigint) returns void language sql as $$
  insert into public.happy_chat_turns(user_id, person_id, scope, user_message, happy_response, behavior_version, memory_generation)
    values (p_user, p_person, 'global', 'synthetic ' || p_tag || ' budget 100 PLN', 'ok', 't', p_gen);
  insert into public.person_happy_conversations(user_id, person_id, user_message, happy_response, behavior_version, memory_generation)
    values (p_user, p_person, 'synthetic ' || p_tag, 'ok', 't', p_gen);
  insert into public.happy_conversation_summaries(user_id, person_id, summary, topics, turn_count, covers_from, covers_until, behavior_version, memory_generation)
    values (p_user, p_person, 'synthetic summary ' || p_tag, '{}', 1, now(), now(), 't', p_gen);
  insert into public.happy_shown_ideas(user_id, person_id, title, title_key, source, memory_generation)
    values (p_user, p_person, 'Idea ' || p_tag, 'idea-' || p_tag || '-chat', 'chat', p_gen),
           (p_user, p_person, 'Idea ' || p_tag, 'idea-' || p_tag || '-page', 'page', p_gen);
  insert into public.happy_actions(user_id, type, payload, status, memory_generation, origin) values
    (p_user, 'save_memory', jsonb_build_object('personId', p_person, 'content', 'chat fact ' || p_tag), 'approved', p_gen, 'chat_tool'),
    (p_user, 'save_memory', jsonb_build_object('personId', p_person, 'content', 'summary fact ' || p_tag), 'pending', p_gen, 'conversation_summary'),
    (p_user, 'save_memory', jsonb_build_object('personId', p_person, 'content', 'legacy pending ' || p_tag), 'pending', p_gen, null),
    (p_user, 'save_memory', jsonb_build_object('personId', p_person, 'content', 'legacy approved ' || p_tag), 'approved', p_gen, null);
  insert into public.memories(user_id, person_id, type, value_text, source, source_record_id)
    select p_user, p_person, 'preference', a.payload ->> 'content', 'happy_action', a.id
      from public.happy_actions a where a.user_id = p_user and a.status = 'approved' and a.payload ->> 'content' like '%' || p_tag;
  insert into public.memories(user_id, person_id, type, value_text, source) values
    (p_user, p_person, 'preference', 'manual fact ' || p_tag, 'manual'),
    (p_user, null, 'memory', 'user global fact ' || p_tag, 'manual');
$$;
select pg_temp.seed(:'A', :'PA', 'a1', null);
select pg_temp.seed(:'A', :'PB', 'a2', null);
select pg_temp.seed(:'B', :'PX', 'b1', null);
-- A /gift/start budget and a chat budget for person A.
set role authenticated; select set_config('request.jwt.claim.sub', :'A', false) is not null as as_a;
select public.record_happy_gift_budget(:'PA', 'gift_page', 'explicit_scope', now() - interval '1 hour', 200, null, 'PLN', 'birthday', null, null, null, gen_random_uuid()) as page_budget \gset
select public.record_happy_gift_budget(:'PA', 'chat_message', 'named_in_message', now(), 120, null, 'PLN', 'christmas', null, null,
  (select id from public.happy_chat_turns where user_id = :'A' and person_id = :'PA' limit 1), null) as chat_budget \gset
reset role;

-- ── Erase as user A ────────────────────────────────────────────────────────
set role authenticated; select set_config('request.jwt.claim.sub', :'A', false) is not null as as_a;
select public.forget_my_happy_conversations() as r1 \gset
reset role;
insert into results select 'erase result counts conversation data', (:'r1'::jsonb ->> 'turns')::int = 2 and (:'r1'::jsonb ->> 'summaries')::int = 2 and (:'r1'::jsonb ->> 'generation')::int = 1, :'r1';
insert into results select 'A: chat turns, legacy turns, summaries erased', not exists (select 1 from public.happy_chat_turns where user_id = :'A') and not exists (select 1 from public.person_happy_conversations where user_id = :'A') and not exists (select 1 from public.happy_conversation_summaries where user_id = :'A'), null;
insert into results select 'A: chat shown ideas erased, page shown ideas kept', not exists (select 1 from public.happy_shown_ideas where user_id = :'A' and source = 'chat') and (select count(*) from public.happy_shown_ideas where user_id = :'A' and source = 'page') = 2, null;
insert into results select 'A: chat/summary proposals and legacy pending proposals erased', not exists (select 1 from public.happy_actions where user_id = :'A' and (origin is not null or status = 'pending')), (select count(*)::text from public.happy_actions where user_id = :'A');
insert into results select 'A: facts from chat-origin proposals erased', not exists (select 1 from public.memories where user_id = :'A' and value_text like 'chat fact%'), null;
insert into results select 'A: legacy approved facts (no origin) kept and reported', (select count(*) from public.memories where user_id = :'A' and value_text like 'legacy approved%') = 2 and (:'r1'::jsonb ->> 'facts_without_origin_kept')::int = 2, null;
insert into results select 'A: manual and global facts untouched', (select count(*) from public.memories where user_id = :'A' and source = 'manual') = 4, null;
insert into results select 'A: /gift/start budget kept, chat budget cascaded', exists (select 1 from public.happy_gift_budgets where id = :'page_budget') and not exists (select 1 from public.happy_gift_budgets where id = :'chat_budget'), null;
insert into results select 'user B untouched by A erasure', (select count(*) from public.happy_chat_turns where user_id = :'B') = 1 and (select count(*) from public.happy_conversation_summaries where user_id = :'B') = 1 and (select count(*) from public.happy_actions where user_id = :'B') = 4 and (select count(*) from public.memories where user_id = :'B') = 4, null;

-- ── Resurrection attempts after erasure ──────────────────────────────────────
select pg_temp.expect_error($q$insert into public.happy_chat_turns(user_id, person_id, scope, user_message, happy_response, behavior_version, memory_generation) values ('00000000-0000-0000-0000-0000000000a1', '00000000-0000-0000-0000-0000000000c1', 'global', 'late', 'late', 't', 0)$q$, 'in-flight AI reply (started at gen 0) cannot write its turn', 'P0409');
select pg_temp.expect_error($q$insert into public.happy_chat_turns(user_id, person_id, scope, user_message, happy_response, behavior_version) values ('00000000-0000-0000-0000-0000000000a1', null, 'global', 'legacy', 'legacy', 't')$q$, 'legacy writer without a generation is rejected after an erasure', 'P0409');
select pg_temp.expect_error($q$insert into public.happy_conversation_summaries(user_id, person_id, summary, topics, turn_count, covers_from, covers_until, behavior_version, memory_generation) values ('00000000-0000-0000-0000-0000000000a1', null, 'late summary', '{}', 1, now(), now(), 't', 0)$q$, 'summary generated from pre-erasure turns is rejected', 'P0409');
select pg_temp.expect_error($q$insert into public.person_happy_conversations(user_id, person_id, user_message, happy_response, behavior_version, memory_generation) values ('00000000-0000-0000-0000-0000000000a1', '00000000-0000-0000-0000-0000000000c1', 'late', 'late', 't', 0)$q$, 'delayed legacy person write is rejected', 'P0409');
select pg_temp.expect_error($q$insert into public.happy_actions(user_id, type, payload, status, memory_generation, origin) values ('00000000-0000-0000-0000-0000000000a1', 'save_memory', '{"personId":"00000000-0000-0000-0000-0000000000c1","content":"late"}', 'pending', 0, 'conversation_summary')$q$, 'delayed summary-derived proposal is rejected', 'P0409');
select pg_temp.expect_error($q$insert into public.happy_shown_ideas(user_id, person_id, title, title_key, source, memory_generation) values ('00000000-0000-0000-0000-0000000000a1', '00000000-0000-0000-0000-0000000000c1', 'late', 'late-chat', 'chat', 0)$q$, 'delayed chat shown-idea write is rejected', 'P0409');
select pg_temp.expect_error($q$insert into public.memories(user_id, person_id, type, value_text, source, source_record_id) values ('00000000-0000-0000-0000-0000000000a1', '00000000-0000-0000-0000-0000000000c1', 'preference', 'approved late', 'happy_action', gen_random_uuid())$q$, 'approving an erased proposal cannot create a fact', 'P0409');
insert into public.happy_shown_ideas(user_id, person_id, title, title_key, source) values (:'A', :'PA', 'page idea', 'page-after', 'page');
insert into results values ('page writes (no generation) still work after erasure', true, null);
insert into public.happy_chat_turns(user_id, person_id, scope, user_message, happy_response, behavior_version, memory_generation) values (:'A', null, 'global', 'new chat', 'ok', 't', 1);
insert into results values ('a new chat right after erasure (current generation) is saved', true, null);
insert into public.happy_chat_turns(user_id, person_id, scope, user_message, happy_response, behavior_version) values (:'B', null, 'global', 'legacy B', 'ok', 't');
insert into results values ('a user who never erased is unaffected (legacy writer)', true, null);

-- ── Repeat erasure, anon, wrong user ──────────────────────────────────────
set role authenticated; select set_config('request.jwt.claim.sub', :'A', false) is not null as as_a;
select public.forget_my_happy_conversations() as r2 \gset
reset role;
insert into results select 'repeat erasure is safe (only the new chat erased, generation 2)', (:'r2'::jsonb ->> 'turns')::int = 1 and (:'r2'::jsonb ->> 'generation')::int = 2 and (:'r2'::jsonb ->> 'facts')::int = 0, :'r2';
set role anon; select set_config('request.jwt.claim.sub', '', false) is not null as as_anon;
select pg_temp.expect_error($q$select public.forget_my_happy_conversations()$q$, 'anon cannot erase', '42501');
reset role;
set role authenticated; select set_config('request.jwt.claim.sub', '', false) is not null as no_sub;
select pg_temp.expect_error($q$select public.forget_my_happy_conversations()$q$, 'no auth.uid (signed out mid-operation) cannot erase', '42501');
select pg_temp.expect_error($q$insert into public.happy_memory_epochs(user_id, generation) values ('00000000-0000-0000-0000-0000000000a2', 99)$q$, 'clients cannot write epochs', '42501');
select set_config('request.jwt.claim.sub', :'B', false) is not null as as_b;
insert into results select 'B sees only its own epoch (none)', count(*) = 0, count(*)::text from public.happy_memory_epochs;
reset role;

-- ── DB failure during erasure is atomic ──────────────────────────────────────
insert into public.happy_chat_turns(user_id, person_id, scope, user_message, happy_response, behavior_version, memory_generation) values (:'A', null, 'global', 'kept on failure', 'ok', 't', 2);
create function pg_temp.boom() returns trigger language plpgsql as $$ begin raise exception 'simulated failure'; end $$;
create trigger zz_boom before delete on public.happy_conversation_summaries for each statement execute function pg_temp.boom();
set role authenticated; select set_config('request.jwt.claim.sub', :'A', false) is not null as as_a;
select pg_temp.expect_error($q$select public.forget_my_happy_conversations()$q$, 'erasure fails loudly on a DB error');
reset role;
drop trigger zz_boom on public.happy_conversation_summaries;
insert into results select 'failed erasure rolled back: data kept, generation unchanged', exists (select 1 from public.happy_chat_turns where user_message = 'kept on failure') and (select generation from public.happy_memory_epochs where user_id = :'A') = 2, null;

-- ── HD-PRIV-002: person deletion ─────────────────────────────────────────────
insert into public.events(id, user_id, title, date, person_id, person_name, recurrence_rule, category) values
  ('00000000-0000-0000-0000-0000000000e1', :'A', 'Synthetic birthday', '2027-03-04', :'PA', 'Synthetic A', 'yearly', 'birthday'),
  ('00000000-0000-0000-0000-0000000000e2', :'A', 'Dinner', '2027-01-10', :'PA', 'Synthetic A', 'none', 'event'),
  ('00000000-0000-0000-0000-0000000000e3', :'A', 'B birthday', '2027-05-05', :'PB', 'Synthetic B', 'yearly', 'birthday');
insert into public.happy_actions(user_id, type, payload, status) values (:'A', 'save_memory', jsonb_build_object('personId', :'PA', 'content', 'A pending'), 'pending');
delete from public.people where id = :'PA';
insert into results select 'person A facts deleted (none left, none orphaned)', not exists (select 1 from public.memories where user_id = :'A' and value_text like '%a1' and value_text <> 'user global fact a1') and (select count(*) from public.memories where user_id = :'A' and person_id is null) = 2, (select count(*)::text from public.memories where user_id = :'A' and person_id is null);
insert into results select 'user global fact (person_id null from the start) kept', exists (select 1 from public.memories where user_id = :'A' and value_text = 'user global fact a1'), null;
insert into results select 'person A action payloads removed', not exists (select 1 from public.happy_actions where payload ->> 'personId' = :'PA'), null;
insert into results select 'person A birthday event removed; other event kept without copied name', not exists (select 1 from public.events where id = '00000000-0000-0000-0000-0000000000e1') and (select person_name is null and person_id is null from public.events where id = '00000000-0000-0000-0000-0000000000e2'), null;
insert into results select 'person A budgets removed', not exists (select 1 from public.happy_gift_budgets where person_id = :'PA'), null;
insert into results select 'person B untouched (facts, events, actions)', (select count(*) from public.memories where person_id = :'PB') >= 2 and exists (select 1 from public.events where id = '00000000-0000-0000-0000-0000000000e3' and person_name = 'Synthetic B'), null;
insert into results select 'other user untouched by person deletion', (select count(*) from public.memories where user_id = :'B') = 4, null;

select (case when ok then 'PASS' else 'FAIL' end) || '  ' || name || coalesce('  [' || left(detail, 90) || ']', '') from results;
select 'TOTAL ' || count(*) || ' PASS ' || count(*) filter (where ok) || ' FAIL ' || count(*) filter (where not ok) from results;
