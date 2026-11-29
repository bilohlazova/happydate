// HD-MEM-002 behavioural tests against a real local Supabase stack
// (GoTrue + PostgREST + Postgres with every migration replayed).
//
// Every assertion about access goes through the public API as a real signed-up
// user, a second user or the anonymous key. The service-role key and direct
// psql are used only to seed rows that clients can never write (chat turns),
// to prove that the service role cannot call the RPC, and for the two
// schema-fault scenarios (missing table, unreadable table) at the end.
//
// Enabled only with RUN_LOCAL_SUPABASE_API_TESTS=1 (CI job
// "Database API / HD-MEM-002 budget store"). All data is synthetic.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { createClient } from "@supabase/supabase-js";
import "./server-test-loader.mjs";

const enabled = process.env.RUN_LOCAL_SUPABASE_API_TESTS === "1";
const skip = enabled ? false : "set RUN_LOCAL_SUPABASE_API_TESTS=1 with a local Supabase stack";
const API_URL = process.env.LOCAL_STACK_API_URL ?? "";
const ANON_KEY = process.env.LOCAL_STACK_ANON_KEY ?? "";
const SERVICE_KEY = process.env.LOCAL_STACK_SERVICE_KEY ?? "";
const DB_CONTAINER = process.env.LOCAL_SUPABASE_DB_CONTAINER ?? "supabase_db_happydate";

const DAY = 86_400_000;
const iso = (msAgo) => new Date(Date.now() - msAgo).toISOString();
const options = { auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false } };

function psql(sql) {
  const result = spawnSync("docker", [
    "exec", "-i", DB_CONTAINER, "psql", "-X", "-v", "ON_ERROR_STOP=1", "-At",
    "-U", "postgres", "-d", "postgres", "-c", sql,
  ], { encoding: "utf8", input: "" });
  assert.equal(result.status, 0, `psql failed\n${result.stderr}`);
  return result.stdout.trim();
}

async function signUp(label) {
  const client = createClient(API_URL, ANON_KEY, options);
  const { data, error } = await client.auth.signUp({
    email: `hd-mem-002-${label}-${randomUUID()}@example.test`,
    password: `Synthetic-${randomUUID()}`,
  });
  assert.equal(error, null, `sign-up ${label}: ${error?.message}`);
  assert.ok(data.session, "local stack must return a session (email confirmations off)");
  return { client, userId: data.user.id };
}

async function insertOwn(user, table, row) {
  const { data, error } = await user.client.from(table).insert({ ...row, user_id: user.userId }).select("id").single();
  assert.equal(error, null, `${table} insert: ${error?.message}`);
  return data.id;
}

function seedTurn(userId, personId, text, createdAt) {
  const id = randomUUID();
  const quoted = text.replaceAll("'", "''");
  psql(`insert into public.happy_chat_turns (id, user_id, person_id, scope, user_message, happy_response, behavior_version, created_at)
        values ('${id}', '${userId}', '${personId}', 'person', '${quoted}', 'Synthetic reply.', 'hd-mem-002-ci', '${createdAt}')`);
  return id;
}

function rpcArgs(personId, overrides = {}) {
  return {
    p_person_id: personId,
    p_source_type: "gift_page",
    p_person_attribution: "explicit_scope",
    p_stated_at: new Date().toISOString(),
    p_amount_max: 300,
    p_amount_min: null,
    p_currency: "PLN",
    p_occasion: null,
    p_event_id: null,
    p_occurrence_date: null,
    p_source_turn_id: null,
    p_source_request_id: randomUUID(),
    ...overrides,
  };
}

async function waitFor(label, probe, timeoutMs = 20_000) {
  const started = Date.now();
  for (;;) {
    if (await probe()) return;
    if (Date.now() - started > timeoutMs) assert.fail(`timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
}

const ctx = {};
let mods;

test("stack setup: two real users, their people and events through the API", { skip }, async () => {
  assert.ok(API_URL && ANON_KEY && SERVICE_KEY, "LOCAL_STACK_API_URL / _ANON_KEY / _SERVICE_ROLE_KEY are required");
  mods = {
    store: await import("../src/lib/assistant/giftBudgetStore.server.ts"),
    memory: await import("../src/lib/assistant/giftBudgetMemory.server.ts"),
    pure: await import("../src/lib/assistant/giftBudgetMemory.ts"),
    page: await import("../src/lib/gifts/pageGiftBudget.server.ts"),
  };
  ctx.a = await signUp("a");
  ctx.b = await signUp("b");
  ctx.anon = createClient(API_URL, ANON_KEY, options);
  ctx.service = createClient(API_URL, SERVICE_KEY, options);
  ctx.p = {};
  for (const key of ["a1", "a2", "a3", "a4", "a5", "a6", "a7", "a8"]) {
    ctx.p[key] = await insertOwn(ctx.a, "people", { name: `Synthetic person ${key}` });
  }
  ctx.p.b1 = await insertOwn(ctx.b, "people", { name: "Synthetic person b1" });
  ctx.eventB = await insertOwn(ctx.b, "events", { title: "Synthetic B event", date: "2031-02-03", person_id: ctx.p.b1 });
  ctx.turnB = seedTurn(ctx.b.userId, ctx.p.b1, "My budget for a gift for her is 200 PLN", iso(DAY));
});

test("anon and service_role cannot call the RPC; anon cannot read budgets", { skip }, async () => {
  const anonRpc = await ctx.anon.rpc("record_happy_gift_budget", rpcArgs(ctx.p.a1));
  assert.ok(anonRpc.error, "anon RPC must fail");
  const anonRead = await ctx.anon.from("happy_gift_budgets").select("id");
  assert.ok(anonRead.error || anonRead.data.length === 0, "anon sees no budget rows");
  const serviceRpc = await ctx.service.rpc("record_happy_gift_budget", rpcArgs(ctx.p.a1));
  assert.ok(serviceRpc.error, "service_role must not write through the user RPC (no auth.uid)");
  const count = await ctx.service.from("happy_gift_budgets").select("id", { count: "exact", head: true });
  assert.equal(count.error, null);
  assert.equal(count.count, 0, "nothing was written by anon or service_role");
});

test("user A records a page budget and reads only their own row", { skip }, async () => {
  const { data: id, error } = await ctx.a.client.rpc("record_happy_gift_budget", rpcArgs(ctx.p.a1));
  assert.equal(error, null, error?.message);
  assert.match(id, /^[0-9a-f-]{36}$/);
  ctx.a1Row = id;
  const own = await ctx.a.client.from("happy_gift_budgets").select("id,user_id,person_id,status,amount_max,currency,source_type,scope_key");
  assert.equal(own.error, null);
  assert.equal(own.data.length, 1);
  assert.deepEqual(
    { ...own.data[0], amount_max: Number(own.data[0].amount_max) },
    { id, user_id: ctx.a.userId, person_id: ctx.p.a1, status: "active", amount_max: 300, currency: "PLN", source_type: "gift_page", scope_key: "general" },
  );
  const bView = await ctx.b.client.from("happy_gift_budgets").select("id").eq("id", id);
  assert.equal(bView.error, null);
  assert.equal(bView.data.length, 0, "user B never sees A's budget");
});

test("foreign or invalid person, foreign event and foreign turn are rejected (P0002)", { skip }, async () => {
  const cases = [
    ["B writes for A's person", ctx.b.client, rpcArgs(ctx.p.a1)],
    ["A writes for an unknown person", ctx.a.client, rpcArgs(randomUUID())],
    ["A writes for B's person", ctx.a.client, rpcArgs(ctx.p.b1)],
    ["A attaches B's event", ctx.a.client, rpcArgs(ctx.p.a2, { p_event_id: ctx.eventB })],
    ["A cites B's chat turn", ctx.a.client, rpcArgs(ctx.p.a2, { p_source_type: "chat_message", p_source_request_id: null, p_source_turn_id: ctx.turnB })],
  ];
  for (const [label, client, args] of cases) {
    const { data, error } = await client.rpc("record_happy_gift_budget", args);
    assert.ok(error, `${label} must fail`);
    assert.equal(error.code, "P0002", `${label}: ${error.code} ${error.message}`);
    assert.equal(data, null);
  }
  const count = await ctx.service.from("happy_gift_budgets").select("id", { count: "exact", head: true });
  assert.equal(count.count, 1, "only A's own row exists");
});

test("no client can insert, update or delete budget rows directly", { skip }, async () => {
  const insert = await ctx.a.client.from("happy_gift_budgets").insert({
    user_id: ctx.a.userId, person_id: ctx.p.a1, amount_max: 999, currency: "PLN", status: "active",
    source_type: "gift_page", source_request_id: randomUUID(), person_attribution: "explicit_scope", stated_at: new Date().toISOString(),
  });
  assert.equal(insert.error?.code, "42501", `insert: ${insert.error?.message}`);
  const update = await ctx.a.client.from("happy_gift_budgets").update({ amount_max: 1 }).eq("id", ctx.a1Row);
  assert.equal(update.error?.code, "42501", `update: ${update.error?.message}`);
  const remove = await ctx.a.client.from("happy_gift_budgets").delete().eq("id", ctx.a1Row);
  assert.equal(remove.error?.code, "42501", `delete: ${remove.error?.message}`);
  const foreign = await ctx.b.client.from("happy_gift_budgets").update({ amount_max: 1 }).eq("id", ctx.a1Row);
  assert.ok(foreign.error, "B cannot update A's row");
  const row = await ctx.a.client.from("happy_gift_budgets").select("amount_max,status").eq("id", ctx.a1Row).single();
  assert.deepEqual({ amount: Number(row.data.amount_max), status: row.data.status }, { amount: 300, status: "active" });
});

test("duplicate source_request_id is idempotent, also under 8 concurrent retries", { skip }, async () => {
  const args = rpcArgs(ctx.p.a2, { p_amount_max: 120 });
  const first = await ctx.a.client.rpc("record_happy_gift_budget", args);
  const again = await ctx.a.client.rpc("record_happy_gift_budget", { ...args, p_amount_max: 999 });
  assert.equal(first.error, null);
  assert.equal(again.data, first.data, "a retry returns the first row and never replaces it");

  const burst = rpcArgs(ctx.p.a3, { p_amount_max: 150 });
  const results = await Promise.all(Array.from({ length: 8 }, () => ctx.a.client.rpc("record_happy_gift_budget", burst)));
  for (const result of results) assert.equal(result.error, null, result.error?.message);
  assert.equal(new Set(results.map((result) => result.data)).size, 1, "all concurrent retries get one id");
  const rows = await ctx.a.client.from("happy_gift_budgets").select("id").eq("source_request_id", burst.p_source_request_id);
  assert.equal(rows.data.length, 1);
  const kept = await ctx.a.client.from("happy_gift_budgets").select("amount_max").eq("id", first.data).single();
  assert.equal(Number(kept.data.amount_max), 120);
});

test("8 concurrent different answers for one scope leave exactly one active budget: the newest", { skip }, async () => {
  const base = Date.now() - 60_000;
  const calls = Array.from({ length: 8 }, (_, index) => rpcArgs(ctx.p.a4, {
    p_occasion: "birthday", p_amount_max: 100 + index, p_stated_at: new Date(base + index * 1000).toISOString(),
  }));
  const results = await Promise.all(calls.map((args) => ctx.a.client.rpc("record_happy_gift_budget", args)));
  for (const result of results) assert.equal(result.error, null, result.error?.message);
  const rows = await ctx.a.client.from("happy_gift_budgets").select("status,amount_max,stated_at").eq("person_id", ctx.p.a4);
  const active = rows.data.filter((row) => row.status === "active");
  assert.equal(active.length, 1, JSON.stringify(rows.data));
  assert.equal(Number(active[0].amount_max), 107, "the latest-stated answer wins regardless of arrival order");
  assert.equal(rows.data.length, 1, "replaced page answers are not kept");
});

test("chat budget, forget tombstone, retries and old statements: no resurrection (flag ON and OFF)", { skip }, async () => {
  const { store, memory, pure } = mods;
  const person = ctx.p.a5;
  const text = "My budget for a gift for her is 200 PLN";
  const statement = pure.extractBudgetStatement(text);
  assert.equal(statement.amount, 200);
  const t1At = iso(2 * DAY);
  const t1 = seedTurn(ctx.a.userId, person, text, t1At);
  const record = (sourceTurnId, statementValue, statedAt) => store.recordGiftBudget({
    client: ctx.a.client, personId: person, statement: statementValue, occasion: null, eventId: null, occurrenceDate: null,
    statedAt, attribution: "explicit_scope", source: "chat_message", sourceTurnId,
  });
  const load = (includeStored) => memory.loadPersonGiftBudgetMemory({
    client: ctx.a.client, userId: ctx.a.userId, personId: person, currentOccasion: null, includeStored,
  });

  const chatRow = await record(t1, statement, t1At);
  assert.ok(chatRow, "chat budget stored");
  assert.deepEqual(pure.applicableGiftBudget((await load(true)).entries), { amount: 200, currency: "PLN" });

  const forgetText = "Forget the budget";
  assert.equal(pure.extractBudgetStatement(forgetText), "clear");
  const t2At = iso(DAY);
  const t2 = seedTurn(ctx.a.userId, person, forgetText, t2At);
  assert.ok(await record(t2, null, t2At), "tombstone stored");

  for (const includeStored of [true, false]) {
    const after = await load(includeStored);
    assert.equal(pure.applicableGiftBudget(after.entries), null, `flag ${includeStored ? "ON" : "OFF"}: forgotten budget is not used`);
    assert.ok(after.clearedAt, "the forget is reported to the prompt");
  }
  assert.equal(await record(t1, statement, t1At), chatRow, "a late retry of the old turn returns the old row");
  const old = await ctx.a.client.rpc("record_happy_gift_budget", rpcArgs(person, { p_stated_at: iso(3 * DAY), p_amount_max: 400 }));
  assert.equal(old.error, null);
  assert.equal(old.data, null, "a statement older than the tombstone changes nothing");
  const rows = await ctx.a.client.from("happy_gift_budgets").select("status").eq("person_id", person);
  assert.deepEqual(rows.data.map((row) => row.status).sort(), ["cleared", "superseded"]);
  assert.equal(pure.applicableGiftBudget((await load(true)).entries), null);
});

test("D2 gift flow: no automatic 150 PLN, explicit answer stored for the right person, shared with HappyBot, no mixing", { skip }, async () => {
  const { page, memory, pure } = mods;
  const resolve = (personId, overrides = {}) => page.resolvePageGiftBudget({
    rls: { client: ctx.a.client }, userId: ctx.a.userId, personId, occasion: "birthday", event: null,
    requestedBudget: null, answeredBudget: null, budgetAnswerId: null, ...overrides,
  });
  const previous = process.env.HAPPY_GIFT_BUDGET_STORE;
  try {
    delete process.env.HAPPY_GIFT_BUDGET_STORE;
    const off = await resolve(ctx.p.a6, { answeredBudget: 250 });
    assert.deepEqual(off.budget?.amount, 250, "flag OFF: the answer is used for this request");
    const offRows = await ctx.a.client.from("happy_gift_budgets").select("id").eq("person_id", ctx.p.a6);
    assert.equal(offRows.data.length, 0, "flag OFF: nothing is stored");

    process.env.HAPPY_GIFT_BUDGET_STORE = "1";
    const oldClient = await resolve(ctx.p.a6, { requestedBudget: { amount: 150, currency: "PLN" } });
    assert.equal(oldClient.budget, null, "the old form default 150 PLN without an answer is ignored");

    const answerId = randomUUID();
    const answered = await resolve(ctx.p.a6, { answeredBudget: 250, budgetAnswerId: answerId });
    assert.equal(answered.budget?.amount, 250);
    await resolve(ctx.p.a6, { answeredBudget: 250, budgetAnswerId: answerId });
    const stored = await ctx.a.client.from("happy_gift_budgets").select("person_id,source_type,person_attribution,occasion,amount_max").eq("person_id", ctx.p.a6);
    assert.equal(stored.data.length, 1, "one row per answer id");
    assert.deepEqual({ ...stored.data[0], amount_max: Number(stored.data[0].amount_max) },
      { person_id: ctx.p.a6, source_type: "gift_page", person_attribution: "explicit_scope", occasion: "birthday", amount_max: 250 });

    const remembered = await resolve(ctx.p.a6);
    assert.equal(remembered.budget?.amount, 250, "a later gift flow reuses the stored answer");
    const happyBot = await memory.loadPersonGiftBudgetMemory({ client: ctx.a.client, userId: ctx.a.userId, personId: ctx.p.a6, currentOccasion: "birthday", includeStored: true });
    assert.deepEqual(pure.applicableGiftBudget(happyBot.entries), { amount: 250, currency: "PLN" }, "HappyBot sees the page answer");

    assert.equal((await resolve(ctx.p.a7)).budget, null, "another person gets no budget");
    const bLoad = await memory.loadPersonGiftBudgetMemory({ client: ctx.b.client, userId: ctx.b.userId, personId: ctx.p.a6, currentOccasion: "birthday", includeStored: true });
    assert.equal(bLoad.entries.length, 0, "user B cannot read A's person budget");

    const chatText = "For her birthday my budget is 180 PLN";
    const turnAt = iso(DAY);
    const turn = seedTurn(ctx.a.userId, ctx.p.a7, chatText, turnAt);
    await mods.store.recordGiftBudget({
      client: ctx.a.client, personId: ctx.p.a7, statement: pure.extractBudgetStatement(chatText), occasion: "birthday",
      eventId: null, occurrenceDate: null, statedAt: turnAt, attribution: "named_in_message", source: "chat_message", sourceTurnId: turn,
    });
    assert.equal((await resolve(ctx.p.a7)).budget?.amount, 180, "the gift flow uses the budget told to HappyBot");

    const flagOff = await memory.loadPersonGiftBudgetMemory({ client: ctx.a.client, userId: ctx.a.userId, personId: ctx.p.a6, currentOccasion: "birthday", includeStored: false });
    assert.equal(pure.applicableGiftBudget(flagOff.entries), null, "flag OFF: stored page answers are not read");
  } finally {
    if (previous === undefined) delete process.env.HAPPY_GIFT_BUDGET_STORE;
    else process.env.HAPPY_GIFT_BUDGET_STORE = previous;
  }
});

test("90-day rule: an older general budget is kept and re-confirmed, a 75-day one applies", { skip }, async () => {
  const { memory, pure } = mods;
  const old = await ctx.a.client.rpc("record_happy_gift_budget", rpcArgs(ctx.p.a8, { p_stated_at: iso(100 * DAY), p_amount_max: 500 }));
  assert.equal(old.error, null);
  const load = () => memory.loadPersonGiftBudgetMemory({ client: ctx.a.client, userId: ctx.a.userId, personId: ctx.p.a8, currentOccasion: null, includeStored: true });
  const stale = await load();
  assert.equal(stale.entries.length, 1, "kept");
  assert.equal(stale.entries[0].applicability, "stale");
  assert.equal(pure.applicableGiftBudget(stale.entries), null, "asked again, not applied");
  const fresh = await ctx.a.client.rpc("record_happy_gift_budget", rpcArgs(ctx.p.a8, { p_stated_at: iso(75 * DAY), p_amount_max: 450 }));
  assert.equal(fresh.error, null);
  assert.deepEqual(pure.applicableGiftBudget((await load()).entries), { amount: 450, currency: "PLN" });
});

test("unreadable table: no budget is used at all, even with a budget in chat text", { skip }, async () => {
  const { store, memory } = mods;
  psql("revoke select on table public.happy_gift_budgets from authenticated");
  try {
    const read = await store.readStoredGiftBudgets({ client: ctx.a.client, userId: ctx.a.userId, personId: ctx.p.a7 });
    assert.equal(read.status, "error");
    const loaded = await memory.loadPersonGiftBudgetMemory({ client: ctx.a.client, userId: ctx.a.userId, personId: ctx.p.a7, currentOccasion: "birthday", includeStored: true });
    assert.deepEqual(loaded, { entries: [], clearedAt: null }, "a hidden tombstone could exist: HappyBot asks");
  } finally {
    psql("grant select on table public.happy_gift_budgets to authenticated");
  }
  const restored = await store.readStoredGiftBudgets({ client: ctx.a.client, userId: ctx.a.userId, personId: ctx.p.a7 });
  assert.equal(restored.status, "ok");
});

test("missing table (code deployed before the migration): read-time budgets only, writes skipped", { skip }, async () => {
  const { store, memory, pure } = mods;
  const read = () => store.readStoredGiftBudgets({ client: ctx.a.client, userId: ctx.a.userId, personId: ctx.p.a7 });
  psql("alter table public.happy_gift_budgets rename to happy_gift_budgets_hd_ci_hidden; notify pgrst, 'reload schema'");
  try {
    await waitFor("PostgREST to drop the table", async () => (await read()).status === "missing");
    const loaded = await memory.loadPersonGiftBudgetMemory({ client: ctx.a.client, userId: ctx.a.userId, personId: ctx.p.a7, currentOccasion: "birthday", includeStored: true });
    assert.deepEqual(pure.applicableGiftBudget(loaded.entries), { amount: 180, currency: "PLN" }, "the user's own chat text still works");
    const write = await store.recordGiftBudget({
      client: ctx.a.client, personId: ctx.p.a7, statement: { amount: 1, minAmount: null, currency: "PLN", occasion: null },
      occasion: null, eventId: null, occurrenceDate: null, statedAt: new Date().toISOString(), attribution: "explicit_scope",
      source: "gift_page", sourceRequestId: randomUUID(),
    });
    assert.equal(write, null, "the write is skipped without throwing");
  } finally {
    psql("alter table public.happy_gift_budgets_hd_ci_hidden rename to happy_gift_budgets; notify pgrst, 'reload schema'");
  }
  await waitFor("PostgREST to see the table again", async () => (await read()).status === "ok");
});
