import type { SupabaseClient } from "@supabase/supabase-js";

/**
 * HD-PRIV-002b: removes the files of deleted people that are still recorded in
 * storage_cleanup_queue, using the owner's own session (Storage RLS allows only
 * the owner's folder). A row is acknowledged only after its removal succeeded;
 * a failure, a crash or a lost acknowledgement leaves it for the next run.
 * Removing a file that is already gone is a no-op. Never logs or returns paths.
 */
export type StorageCleanupResult = { removed: number; failed: number; remaining: number; exhausted: number };

type ClaimedFile = { id: string; bucket: string; object_path: string };

const BUCKETS = new Set(["memory-images", "memory-audio", "person-symbols"]);
const MISSING_FUNCTION = new Set(["PGRST202", "42883", "42P01"]);

export function isMissingStorageCleanup(error: unknown): boolean {
  const code = error && typeof error === "object" && "code" in error ? String((error as { code?: unknown }).code) : "";
  return MISSING_FUNCTION.has(code);
}

export async function processMyStorageCleanup(client: SupabaseClient, limit = 50): Promise<StorageCleanupResult | null> {
  try {
    const { data, error } = await client.rpc("claim_my_storage_cleanup", { p_limit: limit });
    if (error) return null; // not deployed yet, or unavailable: the rows wait
    const claimed = (Array.isArray(data) ? data : []) as ClaimedFile[];
    if (!claimed.length) return { removed: 0, failed: 0, remaining: 0, exhausted: 0 };
    const removed: string[] = [];
    const failed: string[] = [];
    const byBucket = new Map<string, ClaimedFile[]>();
    for (const file of claimed) {
      if (!BUCKETS.has(file.bucket)) { failed.push(file.id); continue; }
      byBucket.set(file.bucket, [...(byBucket.get(file.bucket) ?? []), file]);
    }
    for (const [bucket, files] of byBucket) {
      try {
        const { error: removeError } = await client.storage.from(bucket).remove(files.map((file) => file.object_path));
        (removeError ? failed : removed).push(...files.map((file) => file.id));
      } catch {
        failed.push(...files.map((file) => file.id));
      }
    }
    const finished = await client.rpc("finish_my_storage_cleanup", {
      p_removed: removed,
      p_failed: failed,
      p_error: failed.length ? "storage_failed" : null,
    });
    if (finished.error) return null; // acknowledgement lost: the claim expires and the rows are retried (removal is idempotent)
    const result = (finished.data ?? {}) as Partial<StorageCleanupResult>;
    return {
      removed: Number(result.removed) || 0,
      failed: Number(result.failed) || 0,
      remaining: Number(result.remaining) || 0,
      exhausted: Number(result.exhausted) || 0,
    };
  } catch {
    return null;
  }
}
