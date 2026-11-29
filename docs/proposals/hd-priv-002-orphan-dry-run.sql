-- HD-PRIV-002 — existing orphaned person data: READ-ONLY DRY RUN (counts only).
-- Never run against production without separate approval; it changes nothing,
-- returns no personal values (no names, texts, ids) and needs no service role
-- beyond what the SQL editor already has. Remediation itself is a separate,
-- approved step per category below.
--
-- Provenance categories (no text matching anywhere):
--   A. memories.person_id IS NULL, source = 'happy_action', and the source action's
--      payload.personId names a person that no longer exists: PROVABLY a fact about
--      a deleted person (approved from a proposal for that person).
--   B. memories.person_id IS NULL with any other source: may be a general fact the
--      user saved without a person, or an orphan of a deleted person. Not provable;
--      never deleted automatically (owner review in the UI, opt-in).
--   C. happy_actions whose payload.personId names a deleted person.
--   D. events with person_id IS NULL but person_name set: copied name of a person
--      who was deleted (or unlinked); the event itself is the user's.
begin read only;
select 'A_provable_orphan_facts' as category, count(*) as rows, count(distinct m.user_id) as users
  from public.memories m
  join public.happy_actions a on a.id::text = m.source_record_id::text and a.user_id = m.user_id
 where m.person_id is null and m.source = 'happy_action'
   and a.payload ? 'personId'
   and not exists (select 1 from public.people p where p.id::text = a.payload ->> 'personId')
union all
select 'B_unprovable_personless_facts', count(*), count(distinct m.user_id)
  from public.memories m
 where m.person_id is null
   and not (m.source = 'happy_action' and exists (
     select 1 from public.happy_actions a where a.id::text = m.source_record_id::text and a.user_id = m.user_id))
union all
select 'C_actions_for_deleted_people', count(*), count(distinct a.user_id)
  from public.happy_actions a
 where a.payload ? 'personId'
   and not exists (select 1 from public.people p where p.id::text = a.payload ->> 'personId')
union all
select 'D_events_with_copied_name_only', count(*), count(distinct e.user_id)
  from public.events e
 where e.person_id is null and e.person_name is not null;
rollback;
