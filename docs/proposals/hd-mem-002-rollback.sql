-- HD-MEM-002 rollback (manual, only by separate decision).
-- Step 1 (no data loss, preferred): unset HAPPY_GIFT_BUDGET_STORE in the environment.
--   The app stops reading and writing the table and falls back to read-time
--   budgets from the user's chat messages (assistant-2026-11-28.1 behaviour).
-- Step 2 (destroys stored budgets, including /gift/start answers and "forget" tombstones):
begin;
-- Guard: tombstones ("forget the budget") are the only record that a cleared chat
-- budget must not come back from older messages. Dropping them can resurrect cleared
-- budgets through the read-time fallback. Refuse unless explicitly accepted:
--   set hd_mem_002.accept_tombstone_loss = 'on';
do $guard$
begin
  if to_regclass('public.happy_gift_budgets') is not null
     and exists (select 1 from public.happy_gift_budgets where status = 'cleared')
     and coalesce(current_setting('hd_mem_002.accept_tombstone_loss', true), '') <> 'on' then
    raise exception 'happy_gift_budgets has cleared tombstones; dropping it can resurrect cleared budgets (set hd_mem_002.accept_tombstone_loss = on to proceed)'
      using errcode = 'P0001';
  end if;
end;
$guard$;
drop function if exists public.record_happy_gift_budget(uuid, text, text, timestamptz, numeric, numeric, text, text, uuid, date, uuid, uuid);
drop table if exists public.happy_gift_budgets;
drop function if exists public.happy_gift_budget_scope_key(uuid, date, text);
commit;
-- After step 2, chat budgets that the user had cleared with "forget the budget"
-- can be re-derived from older chat messages only if the read-time fallback is
-- re-enabled; that fallback already honours "forget" statements in chat text.
