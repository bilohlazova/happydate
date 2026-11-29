# HD-PRIV-002: recovering from partial person deletion (Storage)

Status: **implemented in migration `20261129150000_hd_priv_storage_cleanup_queue.sql`** (HD-PRIV-002b). Not applied to any remote project. The original analysis is kept below; the mechanism actually built is described in the next section.

## Implemented mechanism (HD-PRIV-002b)
- `delete_my_person_with_files(person, files)` records the exact owned file paths in `storage_cleanup_queue` and deletes the person **in one transaction**. A rollback keeps both; a path outside the caller's folder or bucket allowlist rejects the whole call.
- The owner's session removes the files (Storage RLS is the second ownership check). `claim_my_storage_cleanup` uses a 2-minute lease, `FOR UPDATE SKIP LOCKED` and at most 5 attempts. `finish_my_storage_cleanup` deletes a row only after its removal succeeded; failures are released with a short code, never a path.
- Retried after each person deletion and on the People page. A lost acknowledgement or a crashed worker is retried after the lease; removing an already-missing file is a no-op. Rows that used up their attempts stay for account deletion and are reported by count.
- No cron, service role or new worker; it reuses the owner-session Storage access the app already has.
- Code deployed before the migration falls back to the previous behaviour.
- Real-stack CI covers scenarios 1–5 and 7–10. Scenario 6 (person deleted during an AI request) is covered by the HD-PRIV-002 late-writer tests.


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
