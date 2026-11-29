// HD-PRIV-002c: one bounded run of the Storage cleanup worker.
// Pure logic over an injected client so it can be tested without Deno.
// Output and logs are counts and short codes only: never user ids or paths.

export const CLEANUP_BUCKETS = ["memory-images", "memory-audio", "person-symbols"] as const;
export const CLEANUP_BATCH_SIZE = 50;
const TOKEN_PATTERN = /^[A-Za-z0-9_-]{32,256}$/;

type Claimed = { id: string; bucket: string; object_path: string };
type RpcResult<T> = { data: T | null; error: { code?: string; message?: string } | null };

export type CleanupClient = {
  rpc(name: string, args: Record<string, unknown>): PromiseLike<RpcResult<unknown>>;
  storage: { from(bucket: string): { remove(paths: string[]): PromiseLike<{ data: unknown; error: unknown }> } };
};

export type CleanupRunResult =
  | { status: 200; body: { claimed: number; removed: number; failed: number; remaining: number | null; exhausted: number | null } }
  | { status: 401 | 500; body: { error: "unauthorized" | "claim_failed" | "finish_failed" } };

export function isWellFormedToken(token: string | null): token is string {
  return typeof token === "string" && TOKEN_PATTERN.test(token);
}

export async function runStorageCleanup(client: CleanupClient, token: string): Promise<CleanupRunResult> {
  const claim = await client.rpc("claim_storage_cleanup_batch", { p_token: token, p_limit: CLEANUP_BATCH_SIZE });
  if (claim.error) {
    return claim.error.code === "42501"
      ? { status: 401, body: { error: "unauthorized" } }
      : { status: 500, body: { error: "claim_failed" } };
  }
  const rows = (Array.isArray(claim.data) ? claim.data : []) as Claimed[];
  const removed: string[] = [];
  const failed: string[] = [];
  for (const bucket of CLEANUP_BUCKETS) {
    const group = rows.filter((row) => row.bucket === bucket && typeof row.object_path === "string");
    if (group.length === 0) continue;
    let ok = false;
    try {
      const { error } = await client.storage.from(bucket).remove(group.map((row) => row.object_path));
      ok = !error;
    } catch {
      ok = false;
    }
    (ok ? removed : failed).push(...group.map((row) => row.id));
  }
  // Rows from an unexpected bucket (impossible under the table check) are released, not removed.
  const known = new Set([...removed, ...failed]);
  for (const row of rows) if (!known.has(row.id)) failed.push(row.id);

  if (rows.length === 0) {
    return { status: 200, body: { claimed: 0, removed: 0, failed: 0, remaining: null, exhausted: null } };
  }
  const finish = await client.rpc("finish_storage_cleanup_batch", {
    p_token: token,
    p_removed: removed,
    p_failed: failed,
    p_error: failed.length ? "storage_failed" : null,
  });
  if (finish.error) return { status: 500, body: { error: "finish_failed" } };
  const summary = (finish.data ?? {}) as { remaining?: number; exhausted?: number };
  return {
    status: 200,
    body: {
      claimed: rows.length,
      removed: removed.length,
      failed: failed.length,
      remaining: typeof summary.remaining === "number" ? summary.remaining : null,
      exhausted: typeof summary.exhausted === "number" ? summary.exhausted : null,
    },
  };
}
