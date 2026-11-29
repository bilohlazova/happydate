import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const { runStorageCleanup, isWellFormedToken, CLEANUP_BATCH_SIZE } = await import("../supabase/functions/storage-cleanup-worker/worker.ts");
const migration = await readFile("supabase/migrations/20261129160000_hd_priv_storage_cleanup_worker.sql", "utf8");
const entry = await readFile("supabase/functions/storage-cleanup-worker/index.ts", "utf8");
const config = await readFile("supabase/config.toml", "utf8");

const TOKEN = "t".repeat(64);
const USER = "00000000-0000-0000-0000-0000000000a1";

function fakeClient({ claim, removeError = {}, finishError = null, throwOn = [] }) {
  const calls = { rpc: [], remove: [] };
  return {
    calls,
    rpc(name, args) {
      calls.rpc.push({ name, args });
      if (name === "claim_storage_cleanup_batch") return Promise.resolve(claim);
      return Promise.resolve(finishError ? { data: null, error: finishError } : { data: { remaining: 0, exhausted: 0 }, error: null });
    },
    storage: {
      from(bucket) {
        return {
          remove(paths) {
            calls.remove.push({ bucket, paths });
            if (throwOn.includes(bucket)) return Promise.reject(new Error("network"));
            return Promise.resolve({ data: [], error: removeError[bucket] ?? null });
          },
        };
      },
    },
  };
}

const rows = [
  { id: "1", bucket: "memory-images", object_path: `${USER}/a.jpg` },
  { id: "2", bucket: "memory-images", object_path: `${USER}/b.jpg` },
  { id: "3", bucket: "memory-audio", object_path: `${USER}/c.m4a` },
  { id: "4", bucket: "person-symbols", object_path: `${USER}/d.png` },
];

test("worker removes exactly the claimed paths per bucket and finishes them", async () => {
  const client = fakeClient({ claim: { data: rows, error: null } });
  const result = await runStorageCleanup(client, TOKEN);
  assert.equal(result.status, 200);
  assert.deepEqual(result.body, { claimed: 4, removed: 4, failed: 0, remaining: 0, exhausted: 0 });
  assert.deepEqual(client.calls.rpc[0], { name: "claim_storage_cleanup_batch", args: { p_token: TOKEN, p_limit: CLEANUP_BATCH_SIZE } });
  assert.deepEqual(client.calls.remove.find((c) => c.bucket === "memory-images").paths, [`${USER}/a.jpg`, `${USER}/b.jpg`]);
  const finish = client.calls.rpc[1];
  assert.equal(finish.name, "finish_storage_cleanup_batch");
  assert.deepEqual(finish.args.p_removed.sort(), ["1", "2", "3", "4"]);
  assert.deepEqual(finish.args.p_failed, []);
  assert.equal(finish.args.p_error, null);
});

test("a failing bucket is released for retry, others are removed", async () => {
  const client = fakeClient({ claim: { data: rows, error: null }, removeError: { "memory-audio": { message: "down" } }, throwOn: ["person-symbols"] });
  const result = await runStorageCleanup(client, TOKEN);
  assert.equal(result.status, 200);
  const finish = client.calls.rpc[1].args;
  assert.deepEqual(finish.p_removed.sort(), ["1", "2"]);
  assert.deepEqual(finish.p_failed.sort(), ["3", "4"]);
  assert.equal(finish.p_error, "storage_failed");
});

test("unexpected buckets are never removed, only released", async () => {
  const client = fakeClient({ claim: { data: [{ id: "9", bucket: "avatars", object_path: `${USER}/x.png` }], error: null } });
  await runStorageCleanup(client, TOKEN);
  assert.equal(client.calls.remove.length, 0);
  assert.deepEqual(client.calls.rpc[1].args.p_failed, ["9"]);
});

test("rejected token maps to 401, other claim errors to 500, empty queue does nothing", async () => {
  assert.equal((await runStorageCleanup(fakeClient({ claim: { data: null, error: { code: "42501" } } }), TOKEN)).status, 401);
  assert.equal((await runStorageCleanup(fakeClient({ claim: { data: null, error: { code: "57014" } } }), TOKEN)).status, 500);
  const empty = fakeClient({ claim: { data: [], error: null } });
  const result = await runStorageCleanup(empty, TOKEN);
  assert.deepEqual(result.body, { claimed: 0, removed: 0, failed: 0, remaining: null, exhausted: null });
  assert.equal(empty.calls.rpc.length, 1);
  assert.equal(empty.calls.remove.length, 0);
});

test("results and logs carry counts only, never ids or paths", async () => {
  const client = fakeClient({ claim: { data: rows, error: null } });
  const text = JSON.stringify((await runStorageCleanup(client, TOKEN)).body);
  assert.doesNotMatch(text, new RegExp(USER));
  assert.doesNotMatch(text, /\.jpg|\.m4a|\.png/);
  assert.match(entry, /console\.log\(JSON\.stringify\(\{ event: "storage_cleanup_run", status: result\.status, \.\.\.result\.body \}\)\)/);
  assert.doesNotMatch(entry, /console\.(log|error)\([^)]*(token|object_path|user_id)/i);
});

test("token shape is checked before any database call", () => {
  assert.equal(isWellFormedToken(null), false);
  assert.equal(isWellFormedToken("short"), false);
  assert.equal(isWellFormedToken("x".repeat(40) + "/../"), false);
  assert.equal(isWellFormedToken(TOKEN), true);
});

test("worker RPCs are service_role only, token-checked and fixed search_path", () => {
  for (const name of ["claim_storage_cleanup_batch", "finish_storage_cleanup_batch"]) {
    assert.match(migration, new RegExp(`function public\\.${name}[\\s\\S]*?security definer[\\s\\S]*?set search_path = ''[\\s\\S]*?storage_cleanup_worker_authorized\\(p_token\\)`, "i"));
    assert.match(migration, new RegExp(`revoke all on function public\\.${name}\\([^)]*\\) from public, anon, authenticated, service_role;`));
    assert.match(migration, new RegExp(`grant execute on function public\\.${name}\\([^)]*\\) to service_role;`));
    assert.doesNotMatch(migration, new RegExp(`grant execute on function public\\.${name}\\([^)]*\\) to [^;]*(anon|authenticated)`));
  }
  assert.match(migration, /from vault\.decrypted_secrets[\s\S]*?name = 'storage_cleanup_worker_token'/);
  assert.match(migration, /interval '5 minutes'/);
  assert.match(migration, /for update skip locked/);
  assert.match(migration, /q\.attempts < 5/);
  assert.match(migration, /\^https:\/\/\[a-z0-9\.-\]\+\/functions\/v1\/storage-cleanup-worker\$/);
  assert.match(migration, /storage_cleanup_attention_needed exhausted=%s stuck=%s pending=%s/);
  assert.doesNotMatch(migration, /vault\.create_secret/);
});

test("function is registered with gateway JWT off and the database token check on", () => {
  assert.match(config, /\[functions\.storage-cleanup-worker\]\s*enabled = true\s*verify_jwt = false/);
  assert.match(entry, /x-storage-cleanup-token/);
  assert.match(entry, /SUPABASE_SERVICE_ROLE_KEY/);
  assert.doesNotMatch(entry, /Deno\.env\.get\("(?!SUPABASE_URL|SUPABASE_SERVICE_ROLE_KEY)/);
});
