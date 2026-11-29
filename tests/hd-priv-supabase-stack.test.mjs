// HD-PRIV-001/002 behavioural tests against a real local Supabase stack
// (GoTrue + PostgREST + Storage + Postgres with every migration replayed).
//
// Users act only through the public API with their own session. psql is used
// to seed rows that no client can write (chat turns, summaries, cache) and to
// hold a second database session open for the race scenarios. The service-role
// client stands for the app server's own writers (it is what they use) and is
// checked to be rejected like any stale writer. Synthetic data only.
//
// Enabled only with RUN_LOCAL_SUPABASE_API_TESTS=1 (CI job "Database API").
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { createClient } from "@supabase/supabase-js";

const enabled = process.env.RUN_LOCAL_SUPABASE_API_TESTS === "1";
const skip = enabled ? false : "set RUN_LOCAL_SUPABASE_API_TESTS=1 with a local Supabase stack";
const API_URL = process.env.LOCAL_STACK_API_URL ?? "";
const ANON_KEY = process.env.LOCAL_STACK_ANON_KEY ?? "";
const SERVICE_KEY = process.env.LOCAL_STACK_SERVICE_KEY ?? "";
const DB_CONTAINER = process.env.LOCAL_SUPABASE_DB_CONTAINER ?? "supabase_db_happydate";
const options = { auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false } };

const psqlArgs = (sql) => ["exec", "-i", DB_CONTAINER, "psql", "-X", "-v", "ON_ERROR_STOP=1", "-At", "-U", "postgres", "-d", "postgres", "-c", sql];

function psql(sql) {
  const result = spawnSync("docker", psqlArgs(sql), { encoding: "utf8", input: "" });
  assert.equal(result.status, 0, `psql failed\n${result.stderr}`);
  return result.stdout.trim();
}

/** A second, concurrent database session. Resolves with {code, stdout, stderr}. */
function psqlAsync(sql) {
  return new Promise((resolve) => {
    const child = spawn("docker", psqlArgs(sql), { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = ""; let stderr = "";
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const count = (sql) => Number(psql(`select count(*) from (${sql}) q`));

async function signUp(label) {
  const client = createClient(API_URL, ANON_KEY, options);
  const { data, error } = await client.auth.signUp({ email: `hd-priv-${label}-${randomUUID()}@example.test`, password: `Synthetic-${randomUUID()}` });
  assert.equal(error, null, `sign-up ${label}: ${error?.message}`);
  assert.ok(data.session);
  return { client, userId: data.user.id };
}

async function person(user, name) {
  const { data, error } = await user.client.from("people").insert({ user_id: user.userId, name }).select("id").single();
  assert.equal(error, null, error?.message);
  return data.id;
}

function seed(userId, personId, tag) {
  psql(`
insert into public.happy_chat_turns(user_id, person_id, scope, user_message, happy_response, behavior_version)
  values ('${userId}', '${personId}', 'person', 'synthetic ${tag} budget 100 PLN', 'ok', 'ci');
insert into public.person_happy_conversations(user_id, person_id, user_message, happy_response, behavior_version)
  values ('${userId}', '${personId}', 'synthetic ${tag}', 'ok', 'ci');
insert into public.happy_conversation_summaries(user_id, person_id, summary, topics, turn_count, covers_from, covers_until, behavior_version)
  values ('${userId}', '${personId}', 'synthetic summary ${tag}', '{}', 1, now(), now(), 'ci');
insert into public.happy_shown_ideas(user_id, person_id, title, title_key, source) values
  ('${userId}', '${personId}', 'Idea ${tag}', 'idea-${tag}-chat', 'chat'),
  ('${userId}', '${personId}', 'Idea ${tag}', 'idea-${tag}-page', 'page');
insert into public.happy_actions(user_id, type, payload, status, origin) values
  ('${userId}', 'save_memory', jsonb_build_object('personId', '${personId}', 'content', 'chat fact ${tag}'), 'approved', 'chat_tool'),
  ('${userId}', 'save_memory', jsonb_build_object('personId', '${personId}', 'content', 'discovery fact ${tag}'), 'pending', 'gift_discovery');
insert into public.memories(user_id, person_id, type, value_text, source, source_record_id)
  select '${userId}', '${personId}', 'preference', a.payload ->> 'content', 'happy_action', a.id
    from public.happy_actions a where a.user_id = '${userId}' and a.payload ->> 'content' = 'chat fact ${tag}';
insert into public.memories(user_id, person_id, type, value_text, source) values ('${userId}', '${personId}', 'preference', 'manual fact ${tag}', 'manual');
insert into public.ai_gift_cache(person_id, occasion, locale, ideas) values ('${personId}', 'birthday', 'en', '[{"title":"cached ${tag}"}]');`);
}

const ctx = {};

test("stack setup: users, people and conversation-derived data", { skip }, async () => {
  assert.ok(API_URL && ANON_KEY && SERVICE_KEY, "LOCAL_STACK_* variables are required");
  ctx.a = await signUp("a");
  ctx.b = await signUp("b");
  ctx.anon = createClient(API_URL, ANON_KEY, options);
  ctx.service = createClient(API_URL, SERVICE_KEY, options);
  ctx.pa = await person(ctx.a, "Synthetic A1");
  ctx.pb = await person(ctx.a, "Synthetic A2");
  ctx.px = await person(ctx.b, "Synthetic B1");
  seed(ctx.a.userId, ctx.pa, "a1");
  seed(ctx.a.userId, ctx.pb, "a2");
  seed(ctx.b.userId, ctx.px, "b1");
  const turn = psql(`select id from public.happy_chat_turns where user_id = '${ctx.a.userId}' and person_id = '${ctx.pa}' limit 1`);
  const page = await ctx.a.client.rpc("record_happy_gift_budget", { p_person_id: ctx.pa, p_source_type: "gift_page", p_person_attribution: "explicit_scope", p_stated_at: new Date(Date.now() - 3_600_000).toISOString(), p_amount_max: 200, p_currency: "PLN", p_occasion: "birthday", p_source_request_id: randomUUID() });
  const chat = await ctx.a.client.rpc("record_happy_gift_budget", { p_person_id: ctx.pa, p_source_type: "chat_message", p_person_attribution: "named_in_message", p_stated_at: new Date().toISOString(), p_amount_max: 120, p_currency: "PLN", p_occasion: "christmas", p_source_turn_id: turn });
  assert.equal(page.error, null, page.error?.message);
  assert.equal(chat.error, null, chat.error?.message);
  ctx.pageBudget = page.data;
  ctx.chatBudget = chat.data;
});

test("anon and service_role cannot call the erase RPC", { skip }, async () => {
  assert.ok((await ctx.anon.rpc("forget_my_happy_conversations")).error, "anon");
  assert.ok((await ctx.service.rpc("forget_my_happy_conversations")).error, "service_role (no user)");
  assert.equal(count(`select 1 from public.happy_memory_epochs`), 0, "nothing was erased");
});

test("user A erases through the API: conversation-derived data and cache gone, the rest kept, B untouched", { skip }, async () => {
  const { data, error } = await ctx.a.client.rpc("forget_my_happy_conversations");
  assert.equal(error, null, error?.message);
  assert.equal(data.generation, 1);
  assert.equal(data.turns, 2);
  assert.equal(data.summaries, 2);
  assert.equal(data.gift_cache, 2, "cached page ideas may reflect chat; they are cleared");
  const a = ctx.a.userId;
  for (const table of ["happy_chat_turns", "person_happy_conversations", "happy_conversation_summaries"]) {
    const read = await ctx.a.client.from(table).select("id");
    assert.equal(read.error, null);
    assert.equal(read.data.length, 0, `${table} empty for A`);
  }
  assert.equal(count(`select 1 from public.happy_shown_ideas where user_id = '${a}' and source = 'chat'`), 0);
  assert.equal(count(`select 1 from public.happy_shown_ideas where user_id = '${a}' and source = 'page'`), 2, "page records stay");
  assert.equal(count(`select 1 from public.memories where user_id = '${a}' and value_text like 'chat fact%'`), 0, "facts from chat proposals erased");
  assert.equal(count(`select 1 from public.memories where user_id = '${a}' and source = 'manual'`), 2, "manual knowledge stays");
  assert.equal(count(`select 1 from public.happy_actions where user_id = '${a}' and origin = 'gift_discovery'`), 2, "gift page answers stay");
  assert.equal(count(`select 1 from public.ai_gift_cache c join public.people p on p.id = c.person_id where p.user_id = '${a}'`), 0);
  assert.equal(count(`select 1 from public.happy_gift_budgets where id = '${ctx.pageBudget}'`), 1, "/gift/start budget stays");
  assert.equal(count(`select 1 from public.happy_gift_budgets where id = '${ctx.chatBudget}'`), 0, "chat budget cascaded with its turn");
  const b = ctx.b.userId;
  assert.equal(count(`select 1 from public.happy_chat_turns where user_id = '${b}'`), 1);
  assert.equal(count(`select 1 from public.ai_gift_cache where person_id = '${ctx.px}'`), 1);
  assert.equal(count(`select 1 from public.memories where user_id = '${b}'`), 2);
  const epochA = await ctx.a.client.from("happy_memory_epochs").select("generation");
  assert.deepEqual(epochA.data, [{ generation: 1 }]);
  const epochB = await ctx.b.client.from("happy_memory_epochs").select("generation");
  assert.deepEqual(epochB.data, [], "B cannot see A's epoch");
  const write = await ctx.a.client.from("happy_memory_epochs").update({ generation: 0 }).eq("user_id", a);
  assert.ok(write.error, "A cannot reset the epoch");
});

test("stale server writes after erasure are rejected (P0409); current-generation writes work", { skip }, async () => {
  const a = ctx.a.userId;
  const stale = [
    ["chat turn", "happy_chat_turns", { user_id: a, person_id: ctx.pa, scope: "person", user_message: "late", happy_response: "late", behavior_version: "ci", memory_generation: 0 }],
    ["legacy writer without generation", "happy_chat_turns", { user_id: a, person_id: null, scope: "global", user_message: "legacy", happy_response: "legacy", behavior_version: "ci" }],
    ["rolling summary", "happy_conversation_summaries", { user_id: a, person_id: null, summary: "late", topics: [], turn_count: 1, covers_from: new Date().toISOString(), covers_until: new Date().toISOString(), behavior_version: "ci", memory_generation: 0 }],
    ["chat shown idea", "happy_shown_ideas", { user_id: a, person_id: ctx.pa, title: "late", title_key: "late-chat", source: "chat", memory_generation: 0 }],
    ["summary proposal", "happy_actions", { user_id: a, type: "save_memory", payload: { personId: ctx.pa, content: "late" }, status: "pending", origin: "conversation_summary", memory_generation: 0 }],
    ["gift idea cache from a page generation started before the erasure", "ai_gift_cache", { person_id: ctx.pa, occasion: "birthday", locale: "en", ideas: [], memory_generation: 0 }],
    ["fact from an erased proposal", "memories", { user_id: a, person_id: ctx.pa, type: "preference", value_text: "late", source: "happy_action", source_record_id: randomUUID() }],
  ];
  for (const [label, table, row] of stale) {
    const { error } = await ctx.service.from(table).insert(row);
    assert.equal(error?.code, "P0409", `${label}: ${error?.code} ${error?.message}`);
  }
  const okTurn = await ctx.service.from("happy_chat_turns").insert({ user_id: a, person_id: null, scope: "global", user_message: "new chat", happy_response: "ok", behavior_version: "ci", memory_generation: 1 });
  assert.equal(okTurn.error, null, okTurn.error?.message);
  const okCache = await ctx.service.from("ai_gift_cache").insert({ person_id: ctx.pa, occasion: "birthday", locale: "en", ideas: [], memory_generation: 1 });
  assert.equal(okCache.error, null, okCache.error?.message);
  const page = await ctx.service.from("happy_shown_ideas").insert({ user_id: a, person_id: ctx.pa, title: "page", title_key: "page-after", source: "page" });
  assert.equal(page.error, null, "page records are not conversation memory");
  const legacyB = await ctx.service.from("happy_chat_turns").insert({ user_id: ctx.b.userId, person_id: null, scope: "global", user_message: "b", happy_response: "ok", behavior_version: "ci" });
  assert.equal(legacyB.error, null, "a user who never erased is unaffected");
});

test("race: erasure waits for an in-flight writer, then removes what it wrote", { skip }, async () => {
  const a = ctx.a.userId;
  const writer = psqlAsync(`begin;
insert into public.happy_chat_turns(user_id, scope, user_message, happy_response, behavior_version, memory_generation)
  values ('${a}', 'global', 'in flight', 'ok', 'ci', 1);
select pg_sleep(2.5);
commit;`);
  await sleep(700);
  const started = Date.now();
  const { data, error } = await ctx.a.client.rpc("forget_my_happy_conversations");
  const waited = Date.now() - started;
  const writerResult = await writer;
  assert.equal(writerResult.code, 0, writerResult.stderr);
  assert.equal(error, null, error?.message);
  assert.ok(waited >= 1000, `erasure waited for the writer (${waited} ms)`);
  assert.equal(data.generation, 2);
  assert.equal(count(`select 1 from public.happy_chat_turns where user_id = '${a}'`), 0, "the in-flight turn is gone too");
});

test("race: a writer that arrives during an erasure waits, then is rejected", { skip }, async () => {
  const a = ctx.a.userId;
  const eraser = psqlAsync(`begin;
set local role authenticated;
select set_config('request.jwt.claim.sub', '${a}', true);
select set_config('request.jwt.claims', '{"sub":"${a}","role":"authenticated"}', true);
select public.forget_my_happy_conversations();
select pg_sleep(2.5);
commit;`);
  await sleep(1000);
  const started = Date.now();
  const { error } = await ctx.service.from("happy_chat_turns").insert({ user_id: a, scope: "global", user_message: "during", happy_response: "ok", behavior_version: "ci", memory_generation: 2 });
  const waited = Date.now() - started;
  const eraserResult = await eraser;
  assert.equal(eraserResult.code, 0, eraserResult.stderr);
  assert.equal(psql(`select generation from public.happy_memory_epochs where user_id = '${a}'`), "3", "the erasure moved to generation 3");
  assert.ok(waited >= 800, `the writer waited for the erasure (${waited} ms)`);
  assert.equal(error?.code, "P0409", `${error?.code} ${error?.message}`);
});

test("person deletion through the API removes the person's data; late writers cannot recreate it", { skip }, async () => {
  const a = ctx.a.userId;
  const pb = ctx.pb;
  psql(`insert into public.events(user_id, title, date, person_id, person_name, recurrence_rule, category) values
    ('${a}', 'Synthetic birthday', '2031-03-04', '${pb}', 'Synthetic A2', 'yearly', 'birthday'),
    ('${a}', 'Synthetic dinner', '2031-01-10', '${pb}', 'Synthetic A2', 'none', 'event');
  insert into public.happy_actions(user_id, type, payload, status) values ('${a}', 'save_memory', jsonb_build_object('personId', '${pb}', 'content', 'pending about A2'), 'pending');`);
  const removed = await ctx.a.client.from("people").delete().eq("id", pb).select("id");
  assert.equal(removed.error, null, removed.error?.message);
  assert.equal(removed.data.length, 1);
  assert.equal(count(`select 1 from public.memories where person_id = '${pb}' or (user_id = '${a}' and value_text like '%a2')`), 0, "facts deleted, none orphaned");
  assert.equal(count(`select 1 from public.happy_actions where payload ->> 'personId' = '${pb}'`), 0, "actions about the person removed");
  assert.equal(count(`select 1 from public.events where user_id = '${a}' and title = 'Synthetic birthday'`), 0, "the person's birthday removed");
  assert.equal(psql(`select coalesce(person_name, '<null>') || '|' || coalesce(person_id::text, '<null>') from public.events where user_id = '${a}' and title = 'Synthetic dinner'`), "<null>|<null>", "other events kept without the copied name");
  assert.equal(count(`select 1 from public.ai_gift_cache where person_id = '${pb}'`), 0);
  const late = await ctx.service.from("happy_actions").insert({ user_id: a, type: "save_memory", payload: { personId: pb, content: "late summary fact" }, status: "pending", origin: "gift_discovery" });
  assert.equal(late.error?.code, "P0409", `late proposal: ${late.error?.code} ${late.error?.message}`);
  const foreign = await ctx.service.from("happy_actions").insert({ user_id: a, type: "save_memory", payload: { personId: ctx.px, content: "B's person" }, status: "pending", origin: "gift_discovery" });
  assert.equal(foreign.error?.code, "P0409", "an action cannot name another user's person");
  assert.equal(count(`select 1 from public.people where id = '${ctx.px}'`), 1, "B's person untouched");
});

test("race: a proposal being written while the person is deleted does not survive", { skip }, async () => {
  const a = ctx.a.userId;
  const pc = await person(ctx.a, "Synthetic A3");
  const writer = psqlAsync(`begin;
insert into public.happy_actions(user_id, type, payload, status, origin)
  values ('${a}', 'save_memory', jsonb_build_object('personId', '${pc}', 'content', 'racing'), 'pending', 'gift_discovery');
select pg_sleep(2);
commit;`);
  await sleep(700);
  const removed = await ctx.a.client.from("people").delete().eq("id", pc).select("id");
  const writerResult = await writer;
  assert.equal(writerResult.code, 0, writerResult.stderr);
  assert.equal(removed.error, null, removed.error?.message);
  assert.equal(removed.data.length, 1);
  assert.equal(count(`select 1 from public.happy_actions where payload ->> 'personId' = '${pc}'`), 0, "the delete waited and its cleanup removed the action");
});

test("storage: owner-only access, other users and anon denied, removal is idempotent, orphans are detectable", { skip }, async () => {
  const a = ctx.a.userId;
  const pd = await person(ctx.a, "Synthetic A4");
  const path = `${a}/${randomUUID()}.webm`;
  const body = new Blob([new Uint8Array([26, 69, 223, 163, 0, 0, 0, 0])], { type: "audio/webm" });
  const upload = await ctx.a.client.storage.from("memory-audio").upload(path, body, { contentType: "audio/webm" });
  assert.equal(upload.error, null, upload.error?.message);
  const memory = await ctx.a.client.from("memories").insert({ user_id: a, person_id: pd, type: "memory", value_text: "synthetic voice note", source: "manual", audio_url: path }).select("id").single();
  assert.equal(memory.error, null, memory.error?.message);

  const foreignUpload = await ctx.b.client.storage.from("memory-audio").upload(`${a}/${randomUUID()}.webm`, body, { contentType: "audio/webm" });
  assert.ok(foreignUpload.error, "B cannot write into A's folder");
  assert.ok((await ctx.b.client.storage.from("memory-audio").download(path)).error, "B cannot read A's file");
  assert.ok((await ctx.anon.storage.from("memory-audio").download(path)).error, "anon cannot read");
  await ctx.b.client.storage.from("memory-audio").remove([path]);
  assert.ok((await ctx.a.client.storage.from("memory-audio").download(path)).data, "B's remove did nothing");

  // Storage is not part of the database transaction: after the person is deleted
  // the file is unreferenced until a cleanup removes it. It is still detectable
  // (owner folder listing minus referenced paths), so a rerunnable sweep can find it.
  const removed = await ctx.a.client.from("people").delete().eq("id", pd);
  assert.equal(removed.error, null);
  assert.equal(count(`select 1 from public.memories where audio_url = '${path}'`), 0, "DB reference gone with the person");
  const listing = await ctx.a.client.storage.from("memory-audio").list(a);
  assert.ok(listing.data.some((entry) => `${a}/${entry.name}` === path), "the unreferenced file is visible to its owner's sweep");

  const first = await ctx.a.client.storage.from("memory-audio").remove([path]);
  assert.equal(first.error, null);
  const again = await ctx.a.client.storage.from("memory-audio").remove([path]);
  assert.equal(again.error, null, "a rerun of the cleanup is a no-op, not an error");
  assert.ok((await ctx.a.client.storage.from("memory-audio").download(path)).error, "file gone");
});

// ── HD-PRIV-002b: recoverable Storage cleanup ──────────────────────────────────
const AUDIO = "memory-audio";
const audioBody = () => new Blob([new Uint8Array([26, 69, 223, 163, 1, 2, 3, 4])], { type: "audio/webm" });

async function personWithFile(user, name) {
  const id = await person(user, name);
  const path = `${user.userId}/${randomUUID()}.webm`;
  const upload = await user.client.storage.from(AUDIO).upload(path, audioBody(), { contentType: "audio/webm" });
  assert.equal(upload.error, null, upload.error?.message);
  const memory = await user.client.from("memories").insert({ user_id: user.userId, person_id: id, type: "memory", value_text: "synthetic note", source: "manual", audio_url: path });
  assert.equal(memory.error, null, memory.error?.message);
  return { id, path };
}
const exists = async (user, path) => Boolean((await user.client.storage.from(AUDIO).download(path)).data);
const queueRows = (userId) => count(`select 1 from public.storage_cleanup_queue where user_id = '${userId}'`);

test("cleanup 1+7: DB deletion commits with its file reference; a Storage failure keeps it; a later run removes the file", { skip }, async () => {
  const { processMyStorageCleanup } = await import("../src/lib/repositories/storageCleanupRepository.ts");
  const a = ctx.a;
  const { id, path } = await personWithFile(a, "Synthetic A5");
  const deleted = await a.client.rpc("delete_my_person_with_files", { p_person_id: id, p_files: [{ bucket: AUDIO, path }] });
  assert.equal(deleted.error, null, deleted.error?.message);
  assert.deepEqual(deleted.data, { deleted: true, queued: 1 });
  assert.equal(count(`select 1 from public.people where id = '${id}'`), 0);
  assert.equal(count(`select 1 from public.memories where audio_url = '${path}'`), 0);
  // Storage outage: the run claims the row, the removal fails, the row is released with a code.
  const claim = await a.client.rpc("claim_my_storage_cleanup", { p_limit: 10 });
  assert.equal(claim.data.length, 1);
  const failed = await a.client.rpc("finish_my_storage_cleanup", { p_removed: [], p_failed: [claim.data[0].id], p_error: "storage_failed" });
  assert.equal(failed.error, null);
  assert.equal(failed.data.remaining, 1);
  assert.ok(await exists(a, path), "the file is still there");
  assert.equal(psql(`select attempts || ':' || last_error from public.storage_cleanup_queue where object_path = '${path}'`), "1:storage_failed");
  assert.doesNotMatch(JSON.stringify(failed.data), /webm|\//, "reporting carries counts only");
  // Storage is back.
  const result = await processMyStorageCleanup(a.client);
  assert.deepEqual(result, { removed: 1, failed: 0, remaining: 0, exhausted: 0 });
  assert.equal(await exists(a, path), false);
  assert.equal(queueRows(a.userId), 0);
});

test("cleanup 2+4: removal succeeded but the acknowledgement was lost / worker restarted: retried after the lease, no error", { skip }, async () => {
  const { processMyStorageCleanup } = await import("../src/lib/repositories/storageCleanupRepository.ts");
  const a = ctx.a;
  const { id, path } = await personWithFile(a, "Synthetic A6");
  await a.client.rpc("delete_my_person_with_files", { p_person_id: id, p_files: [{ bucket: AUDIO, path }] });
  const claim = await a.client.rpc("claim_my_storage_cleanup", { p_limit: 10 });
  assert.equal(claim.data.length, 1);
  assert.equal((await a.client.storage.from(AUDIO).remove([path])).error, null); // removed, then the worker dies before finish
  assert.deepEqual(await processMyStorageCleanup(a.client), { removed: 0, failed: 0, remaining: 0, exhausted: 0 }, "a live lease is not taken by another run");
  psql(`update public.storage_cleanup_queue set claimed_until = now() - interval '1 second' where object_path = '${path}'`); // lease expired
  assert.deepEqual(await processMyStorageCleanup(a.client), { removed: 1, failed: 0, remaining: 0, exhausted: 0 }, "already-missing file: removal is a no-op and the row is acknowledged");
  assert.equal(queueRows(a.userId), 0);
});

test("cleanup 3+9: concurrent runs and concurrent deletion requests do each file once", { skip }, async () => {
  const { processMyStorageCleanup } = await import("../src/lib/repositories/storageCleanupRepository.ts");
  const a = ctx.a;
  const { id, path } = await personWithFile(a, "Synthetic A7");
  const [first, second] = await Promise.all([
    a.client.rpc("delete_my_person_with_files", { p_person_id: id, p_files: [{ bucket: AUDIO, path }] }),
    a.client.rpc("delete_my_person_with_files", { p_person_id: id, p_files: [{ bucket: AUDIO, path }] }),
  ]);
  assert.equal(first.error, null); assert.equal(second.error, null);
  assert.deepEqual([first.data.deleted, second.data.deleted].sort(), [false, true]);
  assert.equal(queueRows(a.userId), 1, "one row");
  const runs = await Promise.all([processMyStorageCleanup(a.client), processMyStorageCleanup(a.client)]);
  assert.equal(runs.reduce((sum, run) => sum + run.removed, 0), 1, "removed exactly once");
  assert.equal(await exists(a, path), false);
  assert.equal(queueRows(a.userId), 0);
});

test("cleanup 5+8: another user's path is rejected and the whole deletion rolls back; others cannot claim or acknowledge my rows", { skip }, async () => {
  const a = ctx.a;
  const b = ctx.b;
  const { id, path } = await personWithFile(a, "Synthetic A8");
  const foreign = `${b.userId}/${randomUUID()}.webm`;
  const similar = `${a.userId.slice(0, 35)}${a.userId.at(-1) === "0" ? "1" : "0"}/${randomUUID()}.webm`;
  for (const bad of [foreign, similar, `${a.userId}/../${b.userId}/x.webm`]) {
    const attempt = await a.client.rpc("delete_my_person_with_files", { p_person_id: id, p_files: [{ bucket: AUDIO, path }, { bucket: AUDIO, path: bad }] });
    assert.ok(attempt.error, `rejected: ${bad.slice(0, 8)}…`);
  }
  const badBucket = await a.client.rpc("delete_my_person_with_files", { p_person_id: id, p_files: [{ bucket: "avatars", path }] });
  assert.ok(badBucket.error, "bucket outside the allowlist");
  assert.equal(count(`select 1 from public.people where id = '${id}'`), 1, "transaction rolled back: the person still exists");
  assert.equal(queueRows(a.userId), 0, "and nothing was queued");
  assert.ok(await exists(a, path));
  const direct = await a.client.from("storage_cleanup_queue").insert({ user_id: a.userId, bucket: AUDIO, object_path: path });
  assert.equal(direct.error?.code, "42501", "no direct writes");
  await a.client.rpc("delete_my_person_with_files", { p_person_id: id, p_files: [{ bucket: AUDIO, path }] });
  const rowId = psql(`select id from public.storage_cleanup_queue where object_path = '${path}'`);
  assert.deepEqual((await b.client.rpc("claim_my_storage_cleanup", { p_limit: 10 })).data, [], "B claims nothing of A");
  const bFinish = await b.client.rpc("finish_my_storage_cleanup", { p_removed: [rowId] });
  assert.equal(bFinish.data.removed, 0, "B cannot acknowledge A's row");
  assert.deepEqual((await b.client.from("storage_cleanup_queue").select("id")).data, [], "B cannot read A's queue");
  assert.ok((await ctx.anon.rpc("claim_my_storage_cleanup", { p_limit: 1 })).error, "anon");
  const pathInError = await a.client.rpc("finish_my_storage_cleanup", { p_removed: [], p_failed: [rowId], p_error: `${a.userId}/secret.webm` });
  assert.ok(pathInError.error, "an error code can never carry a path");
  await (await import("../src/lib/repositories/storageCleanupRepository.ts")).processMyStorageCleanup(a.client);
  assert.equal(await exists(a, path), false);
});

test("cleanup: retries are bounded; exhausted rows stay for account deletion and are reported by count", { skip }, async () => {
  const { processMyStorageCleanup } = await import("../src/lib/repositories/storageCleanupRepository.ts");
  const a = ctx.a;
  const { id, path } = await personWithFile(a, "Synthetic A9");
  await a.client.rpc("delete_my_person_with_files", { p_person_id: id, p_files: [{ bucket: AUDIO, path }] });
  psql(`update public.storage_cleanup_queue set attempts = 5 where object_path = '${path}'`);
  assert.deepEqual(await processMyStorageCleanup(a.client), { removed: 0, failed: 0, remaining: 0, exhausted: 0 }, "nothing claimable");
  const report = await a.client.rpc("finish_my_storage_cleanup", { p_removed: [] });
  assert.equal(report.data.exhausted, 1);
  psql(`update public.storage_cleanup_queue set attempts = 0 where object_path = '${path}'`);
  await processMyStorageCleanup(a.client);
});

test("server worker (HD-PRIV-002c): token-gated, service_role only, removes queued files with no owner session", { skip }, async () => {
  const { runStorageCleanup } = await import("../supabase/functions/storage-cleanup-worker/worker.ts");
  const a = ctx.a;
  const b = ctx.b;
  const token = `ci-${randomUUID()}-${randomUUID()}`.replace(/[^A-Za-z0-9_-]/g, "");
  const service = createClient(API_URL, SERVICE_KEY, options);
  const anon = createClient(API_URL, ANON_KEY, options);
  // Not configured yet: even service_role is rejected.
  const unconfigured = await service.rpc("claim_storage_cleanup_batch", { p_token: token, p_limit: 10 });
  assert.equal(unconfigured.error?.code, "42501");
  psql(`select vault.create_secret('${token}', 'storage_cleanup_worker_token')`);
  for (const [label, client] of [["anon", anon], ["authenticated", a.client]]) {
    const denied = await client.rpc("claim_storage_cleanup_batch", { p_token: token, p_limit: 10 });
    assert.ok(denied.error, `${label} must not claim`);
    const finish = await client.rpc("finish_storage_cleanup_batch", { p_token: token, p_removed: [], p_failed: [] });
    assert.ok(finish.error, `${label} must not finish`);
  }
  const wrong = await service.rpc("claim_storage_cleanup_batch", { p_token: `${token}x`, p_limit: 10 });
  assert.equal(wrong.error?.code, "42501");

  // A's person with a file is deleted; A never comes back. B deleted one just now (grace period).
  const old = await personWithFile(a, "Synthetic A11");
  await a.client.rpc("delete_my_person_with_files", { p_person_id: old.id, p_files: [{ bucket: AUDIO, path: old.path }] });
  psql(`update public.storage_cleanup_queue set created_at = now() - interval '10 minutes' where object_path = '${old.path}'`);
  const fresh = await personWithFile(b, "Synthetic B11");
  await b.client.rpc("delete_my_person_with_files", { p_person_id: fresh.id, p_files: [{ bucket: AUDIO, path: fresh.path }] });
  assert.ok(await exists(a, old.path));

  const run = await runStorageCleanup(service, token);
  assert.equal(run.status, 200, JSON.stringify(run.body));
  assert.ok(run.body.removed >= 1 && run.body.failed === 0, JSON.stringify(run.body));
  assert.doesNotMatch(JSON.stringify(run.body), new RegExp(`${a.userId}|${b.userId}|webm`), "counts only");
  assert.equal(await exists(a, old.path), false, "file removed from real Storage by the worker");
  assert.equal(count(`select 1 from public.storage_cleanup_queue where object_path = '${old.path}'`), 0);
  assert.equal(count(`select 1 from public.storage_cleanup_queue where object_path = '${fresh.path}' and attempts = 0`), 1, "rows inside the grace period are left to the owner");
  assert.ok(await exists(b, fresh.path));
  // Idempotent: a second run with nothing eligible does nothing.
  const again = await runStorageCleanup(service, token);
  assert.equal(again.body.removed, 0);
  // B's own session still drains B's row (both paths coexist).
  const { processMyStorageCleanup } = await import("../src/lib/repositories/storageCleanupRepository.ts");
  assert.equal((await processMyStorageCleanup(b.client)).removed, 1);
  assert.equal(await exists(b, fresh.path), false);
});

test("cleanup 10: old client (direct delete) still works with the new schema; queue rows go with the account", { skip }, async () => {
  const a = ctx.a;
  const legacy = await person(a, "Synthetic A10");
  const removed = await a.client.from("people").delete().eq("id", legacy).select("id");
  assert.equal(removed.error, null);
  assert.equal(removed.data.length, 1);
  const c = await signUp("c");
  const { id, path } = await personWithFile(c, "Synthetic C1");
  await c.client.rpc("delete_my_person_with_files", { p_person_id: id, p_files: [{ bucket: AUDIO, path }] });
  assert.equal(queueRows(c.userId), 1);
  psql(`delete from auth.users where id = '${c.userId}'`);
  assert.equal(queueRows(c.userId), 0, "account deletion removes the queue with the user");
});
