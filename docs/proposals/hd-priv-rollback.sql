-- HD-PRIV-001/002 rollback (proposal; NOT a migration; never run anywhere).
-- Reverts supabase/migrations/20261129160000_hd_priv_storage_cleanup_worker.sql,
-- supabase/migrations/20261129150000_hd_priv_storage_cleanup_queue.sql and
-- supabase/migrations/20261129140000_hd_priv_memory_erasure_and_person_cleanup.sql.
-- Roll the application code back first: the HD-PRIV code tolerates a missing
-- epoch table and missing provenance columns, but the Settings → Conversations
-- erase action needs forget_my_happy_conversations().
--
-- Data consequences, read before running:
--  * happy_memory_epochs is dropped: requests that started before a past
--    erasure are no longer rejected (resurrection protection ends).
--  * happy_actions.origin and every memory_generation column are dropped: the
--    record of which proposals came from chat is lost, so a later
--    re-application cannot tell chat proposals from page ones.
--  * storage_cleanup_queue is dropped: files of deleted people still waiting
--    for removal are no longer tracked (account deletion still removes them).
--  * memories.person_id goes back to ON DELETE SET NULL: deleting a person
--    leaves orphaned facts again (the pre-HD-PRIV behaviour).
-- Guard: refuses to run while any user has erased conversations, unless
-- hd_priv.accept_protection_loss = on is set for the session.
begin;

do $guard$
begin
  if exists (select 1 from public.happy_memory_epochs where generation > 0)
     and coalesce(current_setting('hd_priv.accept_protection_loss', true), 'off') <> 'on' then
    raise exception 'users have erased conversations; set hd_priv.accept_protection_loss = on to roll back anyway';
  end if;
  if to_regclass('public.storage_cleanup_queue') is not null
     and exists (select 1 from public.storage_cleanup_queue)
     and coalesce(current_setting('hd_priv.accept_protection_loss', true), 'off') <> 'on' then
    raise exception 'file removals are still pending; set hd_priv.accept_protection_loss = on to roll back anyway';
  end if;
end
$guard$;

select cron.unschedule(jobname) from cron.job where jobname in ('happydate-storage-cleanup-worker', 'happydate-storage-cleanup-health');
drop function if exists private.check_storage_cleanup_health();
drop function if exists private.invoke_storage_cleanup_worker();
drop function if exists public.finish_storage_cleanup_batch(text, uuid[], uuid[], text);
drop function if exists public.claim_storage_cleanup_batch(text, integer);
drop function if exists private.storage_cleanup_worker_authorized(text);
drop function if exists public.finish_my_storage_cleanup(uuid[], uuid[], text);
drop function if exists public.claim_my_storage_cleanup(integer);
drop function if exists public.delete_my_person_with_files(uuid, jsonb);
drop table if exists public.storage_cleanup_queue;

drop trigger if exists happy_actions_reject_missing_person on public.happy_actions;
drop function if exists private.reject_action_for_missing_person();
drop trigger if exists people_cleanup_owned_data on public.people;
drop function if exists private.cleanup_person_owned_data();

alter table public.memories drop constraint memories_person_id_fkey;
alter table public.memories add constraint memories_person_id_fkey
  foreign key (person_id) references public.people(id) on delete set null;

drop function if exists public.forget_my_happy_conversations();

drop trigger if exists ai_gift_cache_memory_generation on public.ai_gift_cache;
drop function if exists private.enforce_gift_cache_memory_generation();
drop trigger if exists memories_reject_missing_source_action on public.memories;
drop function if exists private.reject_memory_from_missing_action();
drop trigger if exists happy_chat_turns_memory_generation on public.happy_chat_turns;
drop trigger if exists person_happy_conversations_memory_generation on public.person_happy_conversations;
drop trigger if exists happy_conversation_summaries_memory_generation on public.happy_conversation_summaries;
drop trigger if exists happy_shown_ideas_memory_generation on public.happy_shown_ideas;
drop trigger if exists happy_actions_memory_generation on public.happy_actions;
drop function if exists private.enforce_happy_memory_generation();
drop function if exists private.happy_memory_lock_key(uuid);

alter table public.ai_gift_cache drop column if exists memory_generation;
alter table public.happy_actions drop column if exists origin;
alter table public.happy_actions drop column if exists memory_generation;
alter table public.happy_shown_ideas drop column if exists memory_generation;
alter table public.happy_conversation_summaries drop column if exists memory_generation;
alter table public.person_happy_conversations drop column if exists memory_generation;
alter table public.happy_chat_turns drop column if exists memory_generation;
drop table if exists public.happy_memory_epochs;

delete from supabase_migrations.schema_migrations where version in ('20261129160000', '20261129150000', '20261129140000');
commit;
