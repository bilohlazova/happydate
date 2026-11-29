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
  assert.match(route.slice(guard, guard + 600), /\{ error: "memory_unavailable" \},\s*\{ status: 503/);
  const prepare = route.slice(route.indexOf("prepareRequest: async"));
  const guestReturns = prepare.match(/return \{ request: buildGuestAssistantRequest\(clientRequest\) \};/g) ?? [];
  assert.equal(guestReturns.length, 1, "only the unauthenticated path builds a guest request");
  assert.match(prepare, /if \(identity\.kind !== "authenticated" \|\| !identity\.userId\) \{\s*return \{ request: buildGuestAssistantRequest\(clientRequest\) \};/);
  assert.match(prepare, /verified-context-unavailable[\s\S]{0,200}throw error;/);
});

test("UI: memory_unavailable has its own localized message in all five locales and no retry button", async () => {
  const { classifyAiAvailabilityError } = await import("../src/lib/assistant/aiAvailability.ts");
  assert.deepEqual(classifyAiAvailabilityError({ status: 503, error: "memory_unavailable" }), { code: "memory_unavailable", retryAfter: null });
  assert.deepEqual(classifyAiAvailabilityError({ status: 503, error: "service_unavailable" }), { code: "request_failed", retryAfter: null });
  for (const locale of ["en", "uk", "pl", "de", "ru"]) {
    const messages = JSON.parse(await readFile(new URL(`../messages/${locale}/assistant.json`, import.meta.url), "utf8"));
    const text = messages.conversation.memoryUnavailable;
    assert.equal(typeof text, "string", locale);
    assert.ok(text.length > 20 && text.length < 220, locale);
    assert.doesNotMatch(text, /SUPABASE|service.?role|env|key|config|500|503/i, `${locale}: no technical details`);
  }
  const view = await readFile(new URL("../src/components/chat-assistant/ConversationView.tsx", import.meta.url), "utf8");
  assert.match(view, /code === "memory_unavailable" \? memoryUnavailableLabel/);
  assert.match(view, /message\.errorCode !== "memory_unavailable" && <button/);
});
