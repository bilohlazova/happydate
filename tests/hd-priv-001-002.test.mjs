// HD-PRIV-001 (conversation erasure without resurrection) and HD-PRIV-002
// (person deletion) — application-side contracts. Synthetic data only.
// The database guarantees (triggers, locks, cascades, races) are exercised in
// tests/sql/hd-priv-local.sql against every migration replayed locally.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import {
  parseClientMemoryGeneration,
  readMemoryGeneration,
  shouldDropClientConversation,
  withMemoryGeneration,
} from "../src/lib/assistant/memoryGeneration.ts";
import {
  memoryGenerationFor,
  rememberMemoryGeneration,
  announceMemoryErased,
  forgetMemoryGenerations,
} from "../src/lib/happybot/memoryGenerationClient.ts";

const source = (path) => readFile(new URL(`../${path}`, import.meta.url), "utf8");

function epochClient(result) {
  const builder = {
    select() { return builder; }, eq() { return builder; },
    async maybeSingle() { if (result instanceof Error) throw result; return result; },
  };
  return { from() { return builder; } };
}

test("generation read: never erased = 0, erased = its number, unknown = null", async () => {
  assert.equal(await readMemoryGeneration(epochClient({ data: null, error: null }), "u"), 0);
  assert.equal(await readMemoryGeneration(epochClient({ data: { generation: 3 }, error: null }), "u"), 3);
  assert.equal(await readMemoryGeneration(epochClient({ data: { generation: "4" }, error: null }), "u"), 4);
  assert.equal(await readMemoryGeneration(epochClient({ data: null, error: { code: "PGRST205" } }), "u"), null, "table not deployed");
  assert.equal(await readMemoryGeneration(epochClient({ data: null, error: { code: "57014" } }), "u"), null);
  assert.equal(await readMemoryGeneration(epochClient(new Error("network")), "u"), null);
  assert.equal(await readMemoryGeneration(epochClient({ data: { generation: -1 }, error: null }), "u"), null);
});

test("writes carry the generation only when it is known (old schema keeps working)", () => {
  assert.deepEqual(withMemoryGeneration({ a: 1 }, null), { a: 1 }, "no unknown column on a database without the migration");
  assert.deepEqual(withMemoryGeneration({ a: 1 }, 0), { a: 1, memory_generation: 0 });
  assert.deepEqual(withMemoryGeneration({ a: 1 }, 2), { a: 1, memory_generation: 2 });
});

test("stale client conversation: dropped after an erasure unless built in the current generation", () => {
  assert.equal(shouldDropClientConversation(null, undefined), false, "unknown generation: no change");
  assert.equal(shouldDropClientConversation(0, undefined), false, "never erased: old clients unaffected");
  assert.equal(shouldDropClientConversation(2, undefined), true, "erased + old client/cache: dropped");
  assert.equal(shouldDropClientConversation(2, 1), true, "cache from before the erasure (other tab/device)");
  assert.equal(shouldDropClientConversation(2, 2), false, "new chat after the erasure keeps its context");
  assert.equal(parseClientMemoryGeneration("2"), null);
  assert.equal(parseClientMemoryGeneration(-1), null);
  assert.equal(parseClientMemoryGeneration(3), 3);
});

test("browser generation is per owner: account switching never inherits another user's value", () => {
  forgetMemoryGenerations();
  rememberMemoryGeneration("user-a", "2");
  assert.equal(memoryGenerationFor("user-a"), 2);
  assert.equal(memoryGenerationFor("user-b"), undefined);
  assert.equal(memoryGenerationFor(null), undefined);
  rememberMemoryGeneration("user-a", "not-a-number");
  assert.equal(memoryGenerationFor("user-a"), 2, "garbage header ignored");
  announceMemoryErased("user-b", 5); // no window in node: must not throw
  assert.equal(memoryGenerationFor("user-b"), 5);
  forgetMemoryGenerations();
});

test("route: generation read at request start, carried by every conversation write, stale context dropped", async () => {
  const route = await source("src/app/api/ai-chat/route.ts");
  const read = route.indexOf("memoryGeneration = await readMemoryGeneration(rlsSession.client, identity.userId);");
  const build = route.indexOf("buildVerifiedAssistantRequest(clientRequest");
  assert.ok(read > 0 && build > read, "generation is read before the request context is built");
  assert.match(route, /if \(shouldDropClientConversation\(memoryGeneration, clientMemoryGeneration\)\) \{\s*clientRequest = \{ \.\.\.clientRequest, conversation: \[\] \};/);
  for (const call of ["happyResponse: responseText,\n            memoryGeneration,", "source: \"chat_tool\",\n              memoryGeneration,", "signal,\n                memoryGeneration,", "happyResponse: responseText, memoryGeneration });"]) {
    assert.ok(route.includes(call), call);
  }
  assert.match(route, /chatResponse\.headers\.set\(MEMORY_GENERATION_HEADER/);
});

test("summaries: the generation is read before the turns, so a summary of erased turns is refused", async () => {
  const memory = await source("src/lib/assistant/conversationMemory.server.ts");
  const fn = memory.slice(memory.indexOf("export async function summarizeConversationsIfDue"));
  assert.ok(fn.indexOf("readSummaryGeneration(client, input.userId)") < fn.indexOf('from("happy_chat_turns")'));
  assert.match(fn, /happy_conversation_summaries"\)\.insert\(withMemoryGeneration\(/);
  assert.match(fn, /source: "conversation_summary", memoryGeneration,/);
});

test("proposals record their origin; chat shown ideas carry the generation", async () => {
  const queue = await source("src/lib/happy/learning/knowledgeQueue.server.ts");
  assert.match(queue, /origin: input\.source,/);
  const proposal = await source("src/lib/happy/actions/memoryProposal.server.ts");
  assert.match(proposal, /payload: \{ personId: target\.personId, content: parsed\.data\.content \},/, "payload stays the strict tool shape");
  assert.match(proposal, /\.\.\.\(input\.origin \? \{ origin: input\.origin \} : \{\}\)/);
  assert.match(proposal, /memory_generation: input\.memoryGeneration/);
  const shown = await source("src/lib/gift-intelligence/shownGiftIdeas.server.ts");
  assert.match(shown, /input\.source === "chat" && typeof input\.memoryGeneration === "number"/);
});

test("erasure UI: confirmation, result parsing, this tab's chat cache dropped for the same owner", async () => {
  const page = await source("src/app/(app)/settings/conversations/page.tsx");
  assert.match(page, /setStatus\("confirming"\)/);
  assert.match(page, /announceMemoryErased\(ownerAtStart, generation\)/);
  const scoped = await source("src/components/assistant/UserScopedChatAssistant.tsx");
  assert.match(scoped, /erasedOwner === owner\.userId\) setCache\(resetConversationCache\(ownerKey\)\)/);
  const modal = await source("src/components/ChatAssistantModal.tsx");
  assert.match(modal, /memoryGeneration: memoryGenerationFor\(ownerAtStart\),/);
  assert.match(modal, /rememberMemoryGeneration\(ownerAtStart, response\.headers\.get\(MEMORY_GENERATION_HEADER\)\)/);
  for (const locale of ["uk", "en", "pl", "ru", "de"]) {
    const messages = JSON.parse(await source(`messages/${locale}/profile.json`));
    assert.doesNotMatch(messages.conversationSettings.retention, /90|180|365/, `${locale}: no automatic deletion is promised`);
  }
});

test("migration: write-time generation check under per-user locks; owner-only RPC; no retention cron", async () => {
  const sql = await source("supabase/migrations/20261129140000_hd_priv_memory_erasure_and_person_cleanup.sql");
  assert.match(sql, /pg_advisory_xact_lock_shared\(private\.happy_memory_lock_key\(new\.user_id\)\)/);
  assert.match(sql, /perform pg_advisory_xact_lock\(private\.happy_memory_lock_key\(v_user\)\)/);
  for (const table of ["happy_chat_turns", "person_happy_conversations", "happy_conversation_summaries", "happy_shown_ideas", "happy_actions"]) {
    assert.match(sql, new RegExp(`before insert on public\\.${table}`), table);
  }
  assert.match(sql, /grant execute on function public\.forget_my_happy_conversations\(\) to authenticated;/);
  assert.match(sql, /revoke all on table public\.happy_memory_epochs from public, anon, authenticated, service_role;/);
  assert.doesNotMatch(sql, /cron\.schedule/, "retention would delete budgets the product decided to keep");
  assert.match(sql, /foreign key \(person_id\) references public\.people\(id\) on delete cascade/);
});

test("person deletion: files are collected from the person's own rows and own folder before the rows go", async () => {
  const repo = await source("src/lib/repositories/personRepository.ts");
  const fn = repo.slice(repo.indexOf("export async function deletePerson"));
  assert.ok(fn.indexOf("collectPersonStoragePaths(userId, personId)") < fn.indexOf('from("people").delete()'));
  assert.match(repo, /filter\(\(path\) => path\.startsWith\(`\$\{ownFolder\}\$\{personId\}\/`\)\)/);
  assert.match(repo, /getOwnedMemoryImagePaths\(knowledgeFiles\.images, userId\)/);
  assert.match(repo, /listPersonKnowledgeFileValues\(supabase, \{ userId, personId \}\)/, "memories are read only by the Knowledge Repository");
  assert.match(repo, /ownedMemoryAudioPath\(/);
  assert.doesNotMatch(fn, /\.list\(/, "no listing or prefix search");
});
