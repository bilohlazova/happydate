-- HD-MEM-002 rollback (manual, only by separate decision).
-- Step 1 (no data loss, preferred): unset HAPPY_GIFT_BUDGET_STORE in the environment.
--   The app stops reading and writing the table and falls back to read-time
--   budgets from the user's chat messages (assistant-2026-11-28.1 behaviour).
-- Step 2 (destroys stored budgets, including /gift/start answers and "forget" tombstones):
begin;
drop function if exists public.record_happy_gift_budget(uuid, text, text, timestamptz, numeric, numeric, text, text, uuid, date, uuid, uuid);
drop table if exists public.happy_gift_budgets;
drop function if exists public.happy_gift_budget_scope_key(uuid, date, text);
commit;
-- After step 2, chat budgets that the user had cleared with "forget the budget"
-- can be re-derived from older chat messages only if the read-time fallback is
-- re-enabled; that fallback already honours "forget" statements in chat text.
