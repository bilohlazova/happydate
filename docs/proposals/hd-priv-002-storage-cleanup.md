# HD-PRIV-002: recovering from partial person deletion (Storage)

Status: proposal. Nothing here has been implemented or run against any remote project.

## Why a database transaction does not cover the files
Deleting a person is a single database statement (`delete from people`). Its cascades and the `people_cleanup_owned_data` trigger either all commit or all roll back. Storage objects live in a separate service, and removing them is a separate HTTP call. The two can never be one atomic unit, so the client does this:

1. Collect the exact owned paths: the person's symbol images, memory images and memory audio, all under `${userId}/`.
2. Delete the person (atomic in the database).
3. Remove the collected paths. This is best effort.

| Failure | What happens now | Data left behind |
|---|---|---|
| DB error or rollback in step 2 | Step 3 never runs | Nothing. Person, rows and files all intact; the user can retry |
| Partial DB failure | Not possible; one statement, one transaction | — |
| Storage unavailable in step 3 | The person and every DB reference are gone | Unreferenced files in the owner's own folder |
| Crash or tab close between steps 2 and 3 | Same | Same |
| Cleanup rerun | `remove()` of a missing path is a no-op (tested in CI) | — |
| Old request arriving again (memory upload for a deleted person) | The file is uploaded, then the memory insert fails its person FK | One unreferenced file |
| Long AI generation finishing after deletion | Cache, shown ideas and budget inserts fail their person FK. Proposals are rejected by `happy_actions_reject_missing_person`, and a concurrent one is removed by the delete's cleanup (FOR KEY SHARE) | Nothing |
| Delayed background job (summary, knowledge queue) | Same as above | Nothing |

The only residue is **unreferenced files in the owner's own folder**. They contain no database link to the person, but they can still be personal content (photos, voice notes), so they must be removed.

## Proposed mechanism: owner-scoped, idempotent orphan sweep
- **Scope:** one user, their own folders (`${userId}/` in `memory-images`, `memory-audio` and `person-symbols`), using the user's own session. Storage RLS already allows exactly this and nothing more (CI: B cannot read or remove A's files).
- **Rule:** a file is an orphan when no row of that user references it: `memories.images`, `memories.audio_url`, `person_symbols.image_path` and `people.avatar_url`. Files younger than 24 hours are skipped, so an upload whose row is still being written is never touched.
- **Idempotent:** the sweep recomputes the orphan set every time, and removing a missing path is a no-op. Running it twice, or after a partial run, is safe.
- **When:** after `deletePerson` whenever step 3 reported an error, plus once on the next visit to Settings → People. No cron and no service role, and never across users.
- **Observability:** counters only (`files_checked`, `orphans_removed`, `errors`). No paths or names in logs.
- **Account deletion** already removes the user's whole folder and stays the final backstop.

## Not included
- Existing orphaned Knowledge rows or files in staging or production are not modified. Counting them is read-only: `docs/proposals/hd-priv-002-orphan-dry-run.sql` (counts only, never run).
- No production cleanup is run.
