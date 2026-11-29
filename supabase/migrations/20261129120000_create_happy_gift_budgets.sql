-- HD-MEM-002: structured gift budget memory (LOCAL ONLY until separately approved).
--
-- One row = one budget the USER stated for ONE of their people, from one source:
--   * chat_message  - the user's own chat message (source_turn_id, cascades with the turn)
--   * gift_page     - the budget answer on /gift/start (source_request_id, idempotent)
-- A "forget the budget" statement is stored as a tombstone (status = 'cleared',
-- no amount), so an older statement can never be re-derived from history,
-- summaries or caches after the user cleared it.
--
-- Writes go only through public.record_happy_gift_budget (SECURITY DEFINER,
-- caller = auth.uid()), which checks ownership of the person, the event and the
-- source turn, serializes per (user, person, scope) and supersedes the previous
-- active row in the same transaction. Reads: owner-only RLS.
-- Deletion semantics:
--   * "forget the budget" = tombstone via the RPC (older page answers in that
--     scope are hard-deleted; older chat rows stay superseded only so their
--     source turn is not re-read as a budget, and vanish with that turn);
--   * erasure = cascades from person, event, chat turn (conversation deletion)
--     and account. There is no direct DELETE for clients: deleting one chat
--     row alone would let its source message be re-read as a budget.
--   * a superseded page answer is deleted at once (no hidden older copies).

-- Scope of a budget: one event occurrence, one occasion occurrence, one occasion kind, or general.
-- Declared immutable on purpose: fixed 'YYYY-MM-DD' formatting, independent of DateStyle.
create or replace function public.happy_gift_budget_scope_key(p_event_id uuid, p_occurrence_date date, p_occasion text)
returns text
language sql
immutable
set search_path = ''
as $$
  select case
    when p_event_id is not null then 'event:' || p_event_id::text || ':' || coalesce(to_char(p_occurrence_date, 'YYYY-MM-DD'), 'any')
    when p_occurrence_date is not null then 'occurrence:' || coalesce(p_occasion, 'none') || ':' || to_char(p_occurrence_date, 'YYYY-MM-DD')
    when p_occasion is not null then 'occasion:' || p_occasion
    else 'general'
  end
$$;

revoke all on function public.happy_gift_budget_scope_key(uuid, date, text) from public, anon, authenticated, service_role;

create table public.happy_gift_budgets (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  person_id uuid not null references public.people(id) on delete cascade,
  memory_type text not null default 'gift_budget',
  -- Scope: a concrete event occurrence, an occasion kind, or general (all null).
  event_id uuid references public.events(id) on delete cascade,
  occurrence_date date,
  occasion text,
  scope_key text generated always as (public.happy_gift_budget_scope_key(event_id, occurrence_date, occasion)) stored,
  amount_min numeric(12,2),
  amount_max numeric(12,2),
  currency text,
  status text not null default 'active',
  source_type text not null,
  source_turn_id uuid references public.happy_chat_turns(id) on delete cascade,
  source_request_id uuid,
  person_attribution text not null,
  stated_at timestamptz not null,
  valid_until date,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),

  constraint happy_gift_budgets_memory_type_check check (memory_type = 'gift_budget'),
  constraint happy_gift_budgets_occasion_check check (occasion is null or occasion in
    ('birthday','christmas','anniversary','name_day','valentines','wedding','mothers_day','fathers_day')),
  constraint happy_gift_budgets_status_check check (status in ('active','superseded','cleared')),
  constraint happy_gift_budgets_source_type_check check (source_type in ('chat_message','gift_page')),
  constraint happy_gift_budgets_attribution_check check (person_attribution in ('explicit_scope','named_in_message','follow_up')),
  constraint happy_gift_budgets_currency_check check (currency is null or currency ~ '^[A-Z]{3}$'),
  constraint happy_gift_budgets_amount_check check (
    (status = 'cleared' and amount_min is null and amount_max is null and currency is null)
    or (status <> 'cleared' and amount_max is not null and amount_max > 0 and amount_max <= 1000000
        and (amount_min is null or (amount_min > 0 and amount_min < amount_max)))
  ),
  constraint happy_gift_budgets_source_ref_check check (
    (source_type = 'chat_message' and source_turn_id is not null and source_request_id is null)
    or (source_type = 'gift_page' and source_request_id is not null and source_turn_id is null)
  ),
  constraint happy_gift_budgets_page_attribution_check check (source_type <> 'gift_page' or person_attribution = 'explicit_scope'),
  constraint happy_gift_budgets_superseded_chat_only_check check (status <> 'superseded' or source_type = 'chat_message'),
  constraint happy_gift_budgets_stated_at_check check (stated_at <= created_at + interval '5 minutes')
);

comment on table public.happy_gift_budgets is
  'HD-MEM-002: gift budgets the user stated for one person (never a person fact). Writes only via record_happy_gift_budget.';

-- At most one active row per (user, person, scope); older ones are superseded.
create unique index happy_gift_budgets_one_active_idx
  on public.happy_gift_budgets (user_id, person_id, scope_key) where status = 'active';
-- Idempotency: one row per source turn / page request.
create unique index happy_gift_budgets_source_turn_idx
  on public.happy_gift_budgets (source_turn_id) where source_turn_id is not null;
create unique index happy_gift_budgets_source_request_idx
  on public.happy_gift_budgets (user_id, source_request_id) where source_request_id is not null;
create index happy_gift_budgets_owner_person_idx
  on public.happy_gift_budgets (user_id, person_id, stated_at desc);
create index happy_gift_budgets_event_idx
  on public.happy_gift_budgets (event_id) where event_id is not null;

alter table public.happy_gift_budgets enable row level security;

revoke all on table public.happy_gift_budgets from public, anon, authenticated, service_role;
grant select on table public.happy_gift_budgets to authenticated;
-- Account data export (service role, explicit user filter in the exporter).
grant select on table public.happy_gift_budgets to service_role;

create policy "happy_gift_budgets_select_own" on public.happy_gift_budgets
  for select to authenticated using ((select auth.uid()) = user_id);

create trigger trg_happy_gift_budgets_set_updated_at
  before update on public.happy_gift_budgets
  for each row execute function public.set_updated_at();

-- Single write path. Returns the row id (existing row on an idempotent retry).
-- p_amount_max null = "forget the budget" for this scope (tombstone).
create or replace function public.record_happy_gift_budget(
  p_person_id uuid,
  p_source_type text,
  p_person_attribution text,
  p_stated_at timestamptz,
  p_amount_max numeric default null,
  p_amount_min numeric default null,
  p_currency text default null,
  p_occasion text default null,
  p_event_id uuid default null,
  p_occurrence_date date default null,
  p_source_turn_id uuid default null,
  p_source_request_id uuid default null
)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_user_id uuid := (select auth.uid());
  v_existing uuid;
  v_scope text;
  v_id uuid;
  v_status text := case when p_amount_max is null then 'cleared' else 'active' end;
  v_valid_until date := case when p_occurrence_date is not null then p_occurrence_date + 14 else null end;
begin
  if v_user_id is null then
    raise exception 'not authenticated' using errcode = '42501';
  end if;
  if not exists (select 1 from public.people where id = p_person_id and user_id = v_user_id) then
    raise exception 'person not found' using errcode = 'P0002';
  end if;
  if p_event_id is not null and not exists (
    select 1 from public.events
    where id = p_event_id and user_id = v_user_id and (person_id is null or person_id = p_person_id)
  ) then
    raise exception 'event not found' using errcode = 'P0002';
  end if;
  if p_source_turn_id is not null and not exists (
    select 1 from public.happy_chat_turns
    where id = p_source_turn_id and user_id = v_user_id and person_id = p_person_id
  ) then
    raise exception 'source turn not found' using errcode = 'P0002';
  end if;

  v_scope := public.happy_gift_budget_scope_key(p_event_id, p_occurrence_date, p_occasion);

  -- Serialize retries of the same source first, then writers of this (user, person, scope);
  -- the unique indexes are the backstop. The idempotency check runs only after both
  -- locks, so a concurrent retry sees the first call's committed row (READ COMMITTED).
  perform pg_advisory_xact_lock(hashtextextended('hd-mem-002-source|' || coalesce(p_source_turn_id::text, v_user_id::text || '|' || p_source_request_id::text), 0));
  perform pg_advisory_xact_lock(hashtextextended(v_user_id::text || '|' || p_person_id::text || '|' || v_scope, 0));

  -- Idempotent retry: the same source never creates a second row and never replaces the first.
  select id into v_existing from public.happy_gift_budgets
  where (p_source_turn_id is not null and source_turn_id = p_source_turn_id)
     or (p_source_request_id is not null and user_id = v_user_id and source_request_id = p_source_request_id);
  if v_existing is not null then
    return v_existing;
  end if;

  -- A statement older than the current active/cleared row (late retry, clock skew)
  -- changes nothing and is not stored.
  if exists (
    select 1 from public.happy_gift_budgets
    where user_id = v_user_id and person_id = p_person_id and scope_key = v_scope
      and status in ('active','cleared') and stated_at > p_stated_at
  ) then
    return null;
  end if;

  if p_amount_max is null then
    -- Tombstone. Unscoped ("general") clears every scope of this person; an
    -- occasion clears all scopes of that occasion; otherwise just this scope.
    delete from public.happy_gift_budgets
     where user_id = v_user_id and person_id = p_person_id and stated_at <= p_stated_at
       and (source_type = 'gift_page' or status = 'cleared')
       and (v_scope = 'general' or scope_key = v_scope
            or (p_occasion is not null and p_event_id is null and p_occurrence_date is null and occasion = p_occasion));
    update public.happy_gift_budgets
       set status = 'superseded'
     where user_id = v_user_id and person_id = p_person_id and stated_at <= p_stated_at and status = 'active'
       and (v_scope = 'general' or scope_key = v_scope
            or (p_occasion is not null and p_event_id is null and p_occurrence_date is null and occasion = p_occasion));
  else
    -- A page answer is replaced outright; a chat row stays superseded (its source
    -- turn still exists and must not be re-read). Tombstones stay: they keep
    -- blocking anything older even if this newer budget is later erased.
    delete from public.happy_gift_budgets
     where user_id = v_user_id and person_id = p_person_id and scope_key = v_scope
       and status = 'active' and source_type = 'gift_page';
    update public.happy_gift_budgets
       set status = 'superseded'
     where user_id = v_user_id and person_id = p_person_id and scope_key = v_scope and status = 'active';
  end if;

  insert into public.happy_gift_budgets (
    user_id, person_id, event_id, occurrence_date, occasion,
    amount_min, amount_max, currency, status,
    source_type, source_turn_id, source_request_id, person_attribution, stated_at, valid_until
  ) values (
    v_user_id, p_person_id, p_event_id, p_occurrence_date, p_occasion,
    case when p_amount_max is null then null else p_amount_min end,
    p_amount_max,
    case when p_amount_max is null then null else upper(p_currency) end,
    v_status,
    p_source_type, p_source_turn_id, p_source_request_id, p_person_attribution, p_stated_at, v_valid_until
  )
  returning id into v_id;
  return v_id;
end;
$$;

revoke all on function public.record_happy_gift_budget(uuid, text, text, timestamptz, numeric, numeric, text, text, uuid, date, uuid, uuid)
  from public, anon, authenticated, service_role;
grant execute on function public.record_happy_gift_budget(uuid, text, text, timestamptz, numeric, numeric, text, text, uuid, date, uuid, uuid)
  to authenticated;
