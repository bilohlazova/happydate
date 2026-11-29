import "@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "@supabase/supabase-js";
import { isWellFormedToken, runStorageCleanup, type CleanupClient } from "./worker.ts";

// Invoked by pg_cron through pg_net (see migration 20261129160000).
// JWT verification is off at the gateway; the worker token is checked inside
// the database by the claim/finish RPCs, which only service_role may execute.
Deno.serve(async (request) => {
  if (request.method !== "POST") return Response.json({ error: "method_not_allowed" }, { status: 405 });
  const token = request.headers.get("x-storage-cleanup-token");
  if (!isWellFormedToken(token)) return Response.json({ error: "unauthorized" }, { status: 401 });

  const url = Deno.env.get("SUPABASE_URL");
  const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  if (!url || !serviceKey) return Response.json({ error: "not_configured" }, { status: 503 });

  const admin = createClient(url, serviceKey, { auth: { persistSession: false, autoRefreshToken: false } });
  const result = await runStorageCleanup(admin as unknown as CleanupClient, token);
  console.log(JSON.stringify({ event: "storage_cleanup_run", status: result.status, ...result.body }));
  return Response.json(result.body, { status: result.status });
});
