-- HD-PRIV-001 (conversation deletion / memory resurrection) and
-- HD-PRIV-002 (orphaned person data). LOCAL ONLY until separately approved.
--
-- 1. Memory epoch. public.happy_memory_epochs keeps one generation number per
--    user. Erasing conversations bumps it. Every write of conversation-derived
--    data (chat turns, legacy person conversations, summaries, chat-sourced
--    shown ideas, chat/summary memory proposals) carries the generation the
--    request started with. A trigger compares it AT WRITE TIME with the current
--    generation and rejects stale writes. Erasure takes an exclusive per-user
--    advisory lock, writers take the shared one, so either the write commits
--    before the erasure (and is erased) or it runs after it (and is rejected).
-- 2. forget_my_happy_conversations() erases conversation data and everything
--    derived from it whose origin is recorded. /gift/start budgets are kept
--    (product decision 1.3). Idempotent: a repeat call erases nothing new.
-- 3. Person deletion: memories now cascade with the person; person-linked
--    action payloads are removed; the person's birthday events are removed and
--    the copied person_name is cleared on the user's other events.
--
-- No retention cron here (see report: it would delete budgets the product
-- decided to keep). No backfill and no cleanup of existing orphans.

create table public.happy_memory_epochs (
  user_id uuid primary key references auth.users(id) on delete cascade,
  generation bigint not null default 0 check (generation >= 0),
  conversations_erased_at timestamptz,
  updated_at timestamptz not null default now()
);
comment on table public.happy_memory_epochs is
  'HD-PRIV-001: per-user memory generation; bumped by forget_my_happy_conversations. Writes only via that RPC.';
alter table public.happy_memory_epochs enable row level security;
revoke all on table public.happy_memory_epochs from public, anon, authenticated, service_role;
grant select on table public.happy_memory_epochs to authenticated, service_role;
create policy "happy_memory_epochs_select_own" on public.happy_memory_epochs
  for select to authenticated using ((select auth.uid()) = user_id);

-- Generation the writer observed when its request started (null = legacy writer).
alter table public.happy_chat_turns add column memory_generation bigint;
alter table public.person_happy_conversations add column memory_generation bigint;
alter table public.happy_conversation_summaries add column memory_generation bigint;
alter table public.happy_shown_ideas add column memory_generation bigint;
alter table public.happy_actions add column memory_generation bigint;
-- Where a save_memory proposal came from. A column, not a payload key: the save_memory
-- payload schema is strict and is validated again when an approved action executes.
alter table public.happy_actions add column origin text
  check (origin is null or origin in ('chat_tool', 'conversation_summary', 'gift_discovery'));

create schema if not exists private;

create or replace function private.happy_memory_lock_key(p_user_id uuid)
returns bigint
language sql
immutable
set search_path = ''
as $$ select hashtextextended('hd-priv-001|' || p_user_id::text, 0) $$;

-- Applies to conversation-derived rows only (see WHEN clauses on the triggers).
create or replace function private.enforce_happy_memory_generation()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_current bigint;
begin
  -- Wait for a running erasure of this user; then read the committed generation.
  perform pg_advisory_xact_lock_shared(private.happy_memory_lock_key(new.user_id));
  select generation into v_current from public.happy_memory_epochs where user_id = new.user_id;
  if v_current is null or v_current = 0 then
    return new; -- never erased: legacy writers keep working
  end if;
  if new.memory_generation is distinct from v_current then
    raise exception using errcode = 'P0409',
      message = 'stale conversation memory write rejected (erased after the request started)';
  end if;
  return new;
end;
$$;
revoke all on function private.enforce_happy_memory_generation() from public, anon, authenticated, service_role;

create trigger happy_chat_turns_memory_generation
  before insert on public.happy_chat_turns
  for each row execute function private.enforce_happy_memory_generation();
create trigger person_happy_conversations_memory_generation
  before insert on public.person_happy_conversations
  for each row execute function private.enforce_happy_memory_generation();
create trigger happy_conversation_summaries_memory_generation
  before insert on public.happy_conversation_summaries
  for each row execute function private.enforce_happy_memory_generation();
create trigger happy_shown_ideas_memory_generation
  before insert on public.happy_shown_ideas
  for each row when (new.source = 'chat')
  execute function private.enforce_happy_memory_generation();
create trigger happy_actions_memory_generation
  before insert on public.happy_actions
  for each row when (new.type = 'save_memory' and new.origin in ('chat_tool', 'conversation_summary'))
  execute function private.enforce_happy_memory_generation();

-- A fact approved from a proposal that no longer exists (erased meanwhile) is not saved.
create or replace function private.reject_memory_from_missing_action()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if new.source = 'happy_action' and new.source_record_id is not null
     and not exists (select 1 from public.happy_actions a where a.id::text = new.source_record_id::text and a.user_id = new.user_id) then
    raise exception using errcode = 'P0409', message = 'memory source action no longer exists';
  end if;
  return new;
end;
$$;
revoke all on function private.reject_memory_from_missing_action() from public, anon, authenticated, service_role;
create trigger memories_reject_missing_source_action
  before insert on public.memories
  for each row when (new.source = 'happy_action')
  execute function private.reject_memory_from_missing_action();

-- Gift idea cache: page ideas are built from the person profile, which includes
-- what the user told HappyBot. Erasure clears the cache, and a page generation
-- that started before the erasure cannot write it afterwards (same epoch check).
alter table public.ai_gift_cache add column memory_generation bigint;

create or replace function private.enforce_gift_cache_memory_generation()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_user uuid;
  v_current bigint;
begin
  select user_id into v_user from public.people where id = new.person_id;
  if v_user is null then
    return new; -- the person FK rejects the row anyway
  end if;
  perform pg_advisory_xact_lock_shared(private.happy_memory_lock_key(v_user));
  select generation into v_current from public.happy_memory_epochs where user_id = v_user;
  if v_current is null or v_current = 0 then
    return new;
  end if;
  if new.memory_generation is distinct from v_current then
    raise exception using errcode = 'P0409',
      message = 'stale gift idea cache write rejected (erased after the request started)';
  end if;
  return new;
end;
$$;
revoke all on function private.enforce_gift_cache_memory_generation() from public, anon, authenticated, service_role;
create trigger ai_gift_cache_memory_generation
before insert or update on public.ai_gift_cache
for each row execute function private.enforce_gift_cache_memory_generation();

create or replace function public.forget_my_happy_conversations()
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_user uuid := (select auth.uid());
  v_generation bigint;
  v_turns integer := 0;
  v_legacy integer := 0;
  v_summaries integer := 0;
  v_shown integer := 0;
  v_proposals integer := 0;
  v_facts integer := 0;
  v_unknown_origin integer := 0;
  v_gift_cache integer := 0;
begin
  if v_user is null then
    raise exception 'Authentication required' using errcode = '42501';
  end if;
  -- Exclusive: waits for in-flight writers of this user, blocks new ones until commit.
  perform pg_advisory_xact_lock(private.happy_memory_lock_key(v_user));

  insert into public.happy_memory_epochs (user_id, generation, conversations_erased_at, updated_at)
  values (v_user, 1, clock_timestamp(), clock_timestamp())
  on conflict (user_id) do update
    set generation = public.happy_memory_epochs.generation + 1,
        conversations_erased_at = clock_timestamp(),
        updated_at = clock_timestamp()
  returning generation into v_generation;

  -- Cached page ideas may reflect what was said in chat. First, so the count is
  -- exact (deleting facts below also invalidates the cache through its trigger).
  delete from public.ai_gift_cache c
   using public.people p
   where p.id = c.person_id and p.user_id = v_user;
  get diagnostics v_gift_cache = row_count;

  -- Confirmed facts whose recorded origin is a chat message or a summary.
  delete from public.memories m
   using public.happy_actions a
   where m.user_id = v_user and m.source = 'happy_action'
     and m.source_record_id::text = a.id::text and a.user_id = v_user
     and a.origin in ('chat_tool', 'conversation_summary');
  get diagnostics v_facts = row_count;

  -- Facts approved before origins were recorded: kept, counted for the report.
  select count(*) into v_unknown_origin
    from public.memories m join public.happy_actions a on m.source_record_id::text = a.id::text and a.user_id = v_user
   where m.user_id = v_user and m.source = 'happy_action' and a.type = 'save_memory' and a.origin is null;

  -- Proposals derived from conversations (any status), and every pending
  -- save_memory proposal without a recorded origin (they are produced only by
  -- chat and summary flows; a proposal is not confirmed knowledge).
  delete from public.happy_actions
   where user_id = v_user and type = 'save_memory'
     and (origin in ('chat_tool', 'conversation_summary')
          or (origin is null and status = 'pending'));
  get diagnostics v_proposals = row_count;

  delete from public.happy_conversation_summaries where user_id = v_user;
  get diagnostics v_summaries = row_count;
  delete from public.happy_shown_ideas where user_id = v_user and source = 'chat';
  get diagnostics v_shown = row_count;
  delete from public.person_happy_conversations where user_id = v_user;
  get diagnostics v_legacy = row_count;
  -- Chat-sourced budgets (and chat "forget" tombstones) cascade with their turns;
  -- /gift/start budgets have no source turn and stay.
  delete from public.happy_chat_turns where user_id = v_user;
  get diagnostics v_turns = row_count;

  return jsonb_build_object(
    'generation', v_generation,
    'turns', v_turns, 'legacy_turns', v_legacy, 'summaries', v_summaries,
    'shown_ideas', v_shown, 'proposals', v_proposals, 'facts', v_facts,
    'facts_without_origin_kept', v_unknown_origin,
    'gift_cache', v_gift_cache
  );
end;
$$;
revoke all on function public.forget_my_happy_conversations() from public, anon, authenticated, service_role;
grant execute on function public.forget_my_happy_conversations() to authenticated;
comment on function public.forget_my_happy_conversations() is
  'HD-PRIV-001: owner-scoped erasure of conversation memory and its recorded derivatives; bumps the memory generation.';

-- HD-PRIV-002: person deletion.
alter table public.memories drop constraint memories_person_id_fkey;
alter table public.memories add constraint memories_person_id_fkey
  foreign key (person_id) references public.people(id) on delete cascade;

create or replace function private.cleanup_person_owned_data()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  -- Actions carry the person only inside the payload (no FK).
  delete from public.happy_actions
   where user_id = old.user_id and payload ->> 'personId' = old.id::text;
  -- The person's own birthday entries are that person's data.
  delete from public.events
   where user_id = old.user_id and person_id = old.id and category = 'birthday';
  -- Other events stay (they are the user's), without the copied name.
  update public.events set person_name = null
   where user_id = old.user_id and person_id = old.id and person_name is not null;
  return old;
end;
$$;
revoke all on function private.cleanup_person_owned_data() from public, anon, authenticated, service_role;
create trigger people_cleanup_owned_data
  before delete on public.people
  for each row execute function private.cleanup_person_owned_data();

-- A late writer (a knowledge proposal queued by a chat turn or a summary that
-- finished after the person was deleted) must not leave an action about a
-- person who no longer exists: the payload has no FK. FOR KEY SHARE makes a
-- concurrent person delete wait for this insert, so its cleanup trigger sees
-- and removes the action; after the delete, the insert is rejected.
create or replace function private.reject_action_for_missing_person()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_person text := new.payload ->> 'personId';
begin
  if v_person is null then
    return new;
  end if;
  if v_person !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
    raise exception using errcode = '22023', message = 'action personId is not a uuid';
  end if;
  perform 1 from public.people
   where id = v_person::uuid and user_id = new.user_id
   for key share;
  if not found then
    raise exception using errcode = 'P0409', message = 'action person no longer exists';
  end if;
  return new;
end;
$$;
revoke all on function private.reject_action_for_missing_person() from public, anon, authenticated, service_role;
create trigger happy_actions_reject_missing_person
before insert on public.happy_actions
for each row execute function private.reject_action_for_missing_person();
