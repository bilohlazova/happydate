// HD-PREVIEW-001: a signed-in user's chat never silently degrades to a
// context-less, unsaved "guest" reply. Synthetic data only; no provider is reached.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { createAssistantChatResponse } from "../src/lib/assistant/chatServer.ts";
import { isAssistantPersistenceConfigured } from "../src/lib/assistant/chatEnvironment.ts";

test("persistence is configured only with both the Supabase URL and the service role", () => {
  assert.equal(isAssistantPersistenceConfigured({}), false);
  assert.equal(isAssistantPersistenceConfigured({ NEXT_PUBLIC_SUPABASE_URL: "https://x.invalid" }), false);
  assert.equal(isAssistantPersistenceConfigured({ NEXT_PUBLIC_SUPABASE_URL: "https://x.invalid", SUPABASE_SERVICE_ROLE_KEY: "  " }), false);
  assert.equal(isAssistantPersistenceConfigured({ NEXT_PUBLIC_SUPABASE_URL: "https://x.invalid", SUPABASE_SERVICE_ROLE_KEY: "synthetic" }), true);
});

test("a failing verified context ends in 503 before the budget reservation and the provider", async () => {
  let provider = 0;
  let reserved = 0;
  const response = await createAssistantChatResponse(
    { message: "Hi Happy", locale: "en", conversation: [], context: { userName: null, insight: null, events: [] } },
    async function* () { provider += 1; yield "should not happen"; },
    {
      identity: { kind: "authenticated", key: "hd-preview-001" },
      rateLimiter: null,
      logger: () => undefined,
      budget: { async reserve() { reserved += 1; return { allowed: true, reservation: { settle: async () => undefined } }; } },
      prepareRequest: async () => { throw new Error("service role missing"); },
    },
  );
  assert.equal(response.status, 503);
  assert.deepEqual(await response.json(), { error: "service_unavailable" });
  assert.equal(provider, 0, "no reply without the user's memory is generated");
  assert.equal(reserved, 0, "nothing is reserved from the daily AI budget");
});

test("route contract: signed-in chat checks persistence before any paid call and never falls back to guest", async () => {
  const route = await readFile(new URL("../src/app/api/ai-chat/route.ts", import.meta.url), "utf8");
  const guard = route.indexOf("!isAssistantPersistenceConfigured()");
  assert.ok(guard > 0, "persistence guard present");
  assert.ok(guard < route.indexOf("createAssistantChatResponse("), "guard runs before the chat server (and the provider)");
  assert.ok(guard < route.indexOf("readHostedSessionConfig()"), "guard runs before SEC-01 session use");
  assert.match(route.slice(guard, guard + 600), /\{ error: "ai_not_configured" \},\s*\{ status: 503/);
  const prepare = route.slice(route.indexOf("prepareRequest: async"));
  const guestReturns = prepare.match(/return \{ request: buildGuestAssistantRequest\(clientRequest\) \};/g) ?? [];
  assert.equal(guestReturns.length, 1, "only the unauthenticated path builds a guest request");
  assert.match(prepare, /if \(identity\.kind !== "authenticated" \|\| !identity\.userId\) \{\s*return \{ request: buildGuestAssistantRequest\(clientRequest\) \};/);
  assert.match(prepare, /verified-context-unavailable[\s\S]{0,200}throw error;/);
});
