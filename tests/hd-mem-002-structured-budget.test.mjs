// HD-MEM-002: structured gift budget memory, /gift/start budget, server person
// attribution (Phase B/C/D). Synthetic data only; no network, no real database.
// The SQL behaviour (RLS, ownership, idempotency, concurrency, cascades) is
// covered separately against a local Postgres replay of every migration.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import "./server-test-loader.mjs";
import {
  applicableGiftBudget,
  buildGiftBudgetMemory,
  formatGiftBudgetContext,
  isStatedBudgetAmount,
  latestBudgetClear,
} from "../src/lib/assistant/giftBudgetMemory.ts";
import { withServerPersonResolution } from "../src/lib/assistant/serverPersonResolution.ts";
import { decidePageGiftBudget } from "../src/lib/gifts/pageGiftBudget.ts";

const { mapStoredGiftBudgetRow, isGiftBudgetStoreEnabled, recordGiftBudget, loadStoredGiftBudgets } = await import("../src/lib/assistant/giftBudgetStore.server.ts");
const { loadPersonGiftBudgetMemory } = await import("../src/lib/assistant/giftBudgetMemory.server.ts");
const { resolvePageGiftBudget } = await import("../src/lib/gifts/pageGiftBudget.server.ts");

const NOW = new Date("2026-11-29T12:00:00Z");
const P1 = "11111111-1111-4111-8111-111111111111";
const P2 = "22222222-2222-4222-8222-222222222222";
const EV = "33333333-3333-4333-8333-333333333333";
const EV2 = "44444444-4444-4444-8444-444444444444";
const TURN = "55555555-5555-4555-8555-555555555555";

const stored = (overrides = {}) => ({
  id: overrides.id ?? `row-${Math.random()}`,
  kind: "budget",
  amount: 200,
  minAmount: null,
  currency: "PLN",
  occasion: "birthday",
  eventId: null,
  occurrenceDate: null,
  validUntil: null,
  source: "gift_page",
  sourceTurnId: null,
  attribution: "explicit_scope",
  statedAt: "2026-11-20T10:00:00Z",
  ...overrides,
});

/** In-memory stand-in for the RLS client: owner filters are enforced like RLS + .eq(). */
function fakeClient({ turns = [], budgets = [], rpcError = null, readError = false } = {}, log = []) {
  const table = (name) => {
    const filters = [];
    let limitN = Infinity;
    const api = {
      select() { return api; },
      eq(column, value) { filters.push((row) => row[column] === value); return api; },
      in(column, values) { filters.push((row) => values.includes(row[column])); return api; },
      filter() { return api; },
      order() { return api; },
      limit(n) { limitN = n; return api; },
      then(resolve) {
        if (readError && name === "happy_gift_budgets") return resolve({ data: null, error: { message: "x" } });
        const source = name === "happy_gift_budgets" ? budgets : name === "happy_chat_turns" ? turns : [];
        resolve({ data: source.filter((row) => filters.every((f) => f(row))).slice(0, limitN), error: null });
      },
    };
    log.push(`from:${name}`);
    return api;
  };
  return {
    from: table,
    async rpc(name, params) {
      log.push({ rpc: name, params });
      return rpcError ? { data: null, error: rpcError } : { data: "66666666-6666-4666-8666-666666666666", error: null };
    },
  };
}

// ── Phase C.1: /gift/start budget reaches HappyBot ─────────────────────────────

test("C1. a /gift/start budget is a stored entry HappyBot applies for that person and occasion", () => {
  const entries = buildGiftBudgetMemory({ turns: [], stored: [stored()], currentOccasion: "birthday", now: NOW });
  assert.deepEqual(applicableGiftBudget(entries), { amount: 200, currency: "PLN" });
  assert.equal(entries[0].source, "gift_page");
  const block = formatGiftBudgetContext({ personName: "Synthetic", entries, currentOccasion: "birthday" });
  assert.match(block, /entered by the user on the gift page/);
});

test("C1. the page records only the user's answer, idempotently, through the RLS client RPC", async () => {
  const log = [];
  const result = await resolvePageGiftBudget({
    rls: { client: fakeClient({}, log) }, userId: "u1", personId: P1, occasion: "birthday",
    event: { id: EV, category: "birthday", date: "2027-03-04" }, requestedBudget: { amount: 250, currency: "PLN" },
    answeredBudget: 250, budgetAnswerId: TURN, now: NOW,
  });
  // Store is off by default: the answer is used for this request but not recorded.
  assert.deepEqual(result.budget, { amount: 250, currency: "PLN" });
  assert.equal(log.filter((item) => item.rpc).length, 0, "store off: nothing recorded");
  process.env.HAPPY_GIFT_BUDGET_STORE = "1";
  try {
    const recorded = [];
    await resolvePageGiftBudget({
      rls: { client: fakeClient({}, recorded) }, userId: "u1", personId: P1, occasion: "birthday",
      event: { id: EV, category: "birthday", date: "2027-03-04" }, requestedBudget: { amount: 250, currency: "PLN" },
      answeredBudget: 250, budgetAnswerId: TURN, now: NOW,
    });
    const call = recorded.find((item) => item.rpc);
    assert.equal(call.rpc, "record_happy_gift_budget");
    assert.deepEqual(
      [call.params.p_source_type, call.params.p_person_attribution, call.params.p_amount_max, call.params.p_currency, call.params.p_event_id, call.params.p_occurrence_date, call.params.p_source_request_id, call.params.p_occasion],
      ["gift_page", "explicit_scope", 250, "PLN", EV, "2027-03-04", TURN, "birthday"],
    );
  } finally {
    delete process.env.HAPPY_GIFT_BUDGET_STORE;
  }
});

// ── Phase C.2: chat budget reaches the gift flow (page) ───────────────────────

test("C2. with the store on, the page uses the one chat budget that applies to this person and occasion", async () => {
  process.env.HAPPY_GIFT_BUDGET_STORE = "1";
  try {
    const turns = [{ id: TURN, user_id: "u1", person_id: P1, user_message: "бюджет на день народження 300 PLN", created_at: "2026-11-25T10:00:00Z" }];
    const result = await resolvePageGiftBudget({
      rls: { client: fakeClient({ turns }) }, userId: "u1", personId: P1, occasion: "birthday",
      event: { id: null, category: "birthday", date: null }, requestedBudget: null, answeredBudget: null, budgetAnswerId: null, now: NOW,
    });
    assert.deepEqual(result.budget, { amount: 300, currency: "PLN" });
    assert.deepEqual(result.used, { amount: 300, currency: "PLN", origin: "remembered", statedOn: "2026-11-25" });
    const christmas = await resolvePageGiftBudget({
      rls: { client: fakeClient({ turns }) }, userId: "u1", personId: P1, occasion: "christmas",
      event: { id: null, category: "christmas", date: null }, requestedBudget: null, answeredBudget: null, budgetAnswerId: null, now: NOW,
    });
    assert.equal(christmas.budget, null, "a birthday budget is not silently used for Christmas: the page asks");
  } finally {
    delete process.env.HAPPY_GIFT_BUDGET_STORE;
  }
});

// ── Phase C.3/4: across sessions/devices; not lost after many messages ────────

test("C3/C4. a stored budget does not depend on the message window: 5000 newer non-budget turns change nothing", () => {
  const noise = Array.from({ length: 5000 }, (_, index) => ({ id: `n${index}`, userMessage: "а що ще порадиш?", createdAt: new Date(Date.parse("2026-11-21T00:00:00Z") + index * 60_000).toISOString() }));
  const entries = buildGiftBudgetMemory({ turns: noise, stored: [stored()], currentOccasion: "birthday", now: NOW });
  assert.deepEqual(applicableGiftBudget(entries), { amount: 200, currency: "PLN" });
});

// ── Phase C.5/6: people and events never mix ──────────────────────────────────

test("C5. the store loader is scoped by user and person (another person's or user's rows are never read)", async () => {
  const budgets = [
    { id: "a", user_id: "u1", person_id: P1, status: "active", amount_max: 200, currency: "PLN", occasion: "birthday", source_type: "gift_page", person_attribution: "explicit_scope", stated_at: "2026-11-20T10:00:00Z" },
    { id: "b", user_id: "u1", person_id: P2, status: "active", amount_max: 900, currency: "PLN", occasion: "birthday", source_type: "gift_page", person_attribution: "explicit_scope", stated_at: "2026-11-21T10:00:00Z" },
    { id: "c", user_id: "u2", person_id: P1, status: "active", amount_max: 9999, currency: "PLN", occasion: "birthday", source_type: "gift_page", person_attribution: "explicit_scope", stated_at: "2026-11-22T10:00:00Z" },
  ];
  const rows = await loadStoredGiftBudgets({ client: fakeClient({ budgets }), userId: "u1", personId: P1 });
  assert.deepEqual(rows.map((row) => row.amount), [200]);
});

test("C6. budgets of different events (and occurrences) never mix", () => {
  const records = [
    stored({ id: "e1", eventId: EV, occurrenceDate: "2027-03-04", amount: 200, validUntil: "2027-03-18" }),
    stored({ id: "e2", eventId: EV2, occurrenceDate: "2027-05-01", amount: 500, validUntil: "2027-05-15" }),
  ];
  const forEv = buildGiftBudgetMemory({ turns: [], stored: records, currentOccasion: "birthday", currentEventId: EV, currentOccurrenceDate: "2027-03-04", now: NOW });
  assert.deepEqual(applicableGiftBudget(forEv), { amount: 200, currency: "PLN" });
  assert.equal(forEv.find((entry) => entry.eventId === EV2).applicability, "other_occasion");
  const nextYear = buildGiftBudgetMemory({ turns: [], stored: [records[0]], currentOccasion: "birthday", currentEventId: EV, currentOccurrenceDate: "2028-03-04", now: NOW });
  assert.equal(nextYear[0].applicability, "other_occasion", "birthday 2027 is not birthday 2028");
  const expired = buildGiftBudgetMemory({ turns: [], stored: [records[0]], currentOccasion: "birthday", currentEventId: EV, currentOccurrenceDate: "2027-03-04", now: new Date("2027-04-01T00:00:00Z") });
  assert.equal(expired[0].applicability, "stale", "an occurrence budget expires 14 days after the occurrence");
});

// ── Phase C.7: a newer explicit value updates the budget ──────────────────────

test("C7. the newest statement wins across sources (chat over page, page over chat)", () => {
  const page = stored({ statedAt: "2026-11-20T10:00:00Z", amount: 200 });
  const laterChat = { id: "t2", userMessage: "бюджет на день народження 350 PLN", createdAt: "2026-11-26T10:00:00Z" };
  assert.deepEqual(applicableGiftBudget(buildGiftBudgetMemory({ turns: [laterChat], stored: [page], currentOccasion: "birthday", now: NOW })), { amount: 350, currency: "PLN" });
  const laterPage = stored({ statedAt: "2026-11-27T10:00:00Z", amount: 180 });
  assert.deepEqual(applicableGiftBudget(buildGiftBudgetMemory({ turns: [laterChat], stored: [laterPage], currentOccasion: "birthday", now: NOW })), { amount: 180, currency: "PLN" });
  // A chat turn already in the table is read once (no double entry).
  const recorded = stored({ source: "chat_message", sourceTurnId: "t2", attribution: "named_in_message", statedAt: laterChat.createdAt, amount: 350 });
  assert.equal(buildGiftBudgetMemory({ turns: [laterChat], stored: [recorded], currentOccasion: "birthday", now: NOW }).length, 1);
});

// ── Phase C.8/9: never invented; a product price is not a budget ──────────────

test("C8. the page's old 150 PLN default is never a budget; only an answer is", () => {
  const none = decidePageGiftBudget({ requestedBudget: { amount: 150, currency: "PLN" }, answeredBudget: null, remembered: null, rememberedEntry: null });
  assert.deepEqual(none, { budget: null, used: null, record: null });
  const answered = decidePageGiftBudget({ requestedBudget: { amount: 150, currency: "PLN" }, answeredBudget: 220, remembered: null, rememberedEntry: null });
  assert.deepEqual(answered.record, { amount: 220, currency: "PLN" });
});

test("C8. the start page no longer sends a default budget", async () => {
  const page = await readFile(new URL("../src/app/gift/start/StartPageContent.tsx", import.meta.url), "utf8");
  assert.doesNotMatch(page, /budget:\s*150/);
  assert.match(page, /budget: null,\s*budgetAnswerId: null,/);
  assert.match(page, /budget: nextForm\.budget === null \? null :/);
});

test("C9. prices in assistant replies or product offers are never read as budgets", () => {
  // Only user text and stored user rows are inputs; a model reply is not.
  const entries = buildGiftBudgetMemory({ turns: [{ id: "t", userMessage: "що порадиш?", createdAt: "2026-11-25T10:00:00Z" }], currentOccasion: null, now: NOW });
  assert.deepEqual(entries, []);
  assert.equal(isStatedBudgetAmount(89, { userTexts: ["що порадиш?"], entries: [] }), false, "an offer price of 89 is not a stated budget");
  const block = formatGiftBudgetContext({ personName: "S", entries: buildGiftBudgetMemory({ turns: [], stored: [stored()], currentOccasion: "birthday", now: NOW }), currentOccasion: "birthday" });
  assert.match(block, /product prices is NOT a budget/);
});

// ── Phase C.10: a cleared budget is never restored ────────────────────────────

test("C10. a 'forget' tombstone blocks older chat text, older page answers and summaries", () => {
  const olderChat = { id: "t1", userMessage: "бюджет 200 PLN", createdAt: "2026-11-20T10:00:00Z" };
  const olderPage = stored({ statedAt: "2026-11-21T10:00:00Z", occasion: null });
  const tombstone = stored({ kind: "clear", amount: null, currency: null, occasion: null, source: "chat_message", sourceTurnId: "t9", attribution: "named_in_message", statedAt: "2026-11-25T10:00:00Z" });
  const entries = buildGiftBudgetMemory({ turns: [olderChat], stored: [olderPage, tombstone], currentOccasion: null, now: NOW });
  assert.deepEqual(entries, []);
  const block = formatGiftBudgetContext({ personName: "S", entries, currentOccasion: null, clearedAt: latestBudgetClear([olderPage, tombstone]) });
  assert.match(block, /CLEARED BY THE USER ON 2026-11-25/);
  assert.match(block, /Do not use any budget from conversation summaries/);
  // An occasion tombstone clears only that occasion, including its event-scoped rows.
  const birthdayClear = stored({ kind: "clear", amount: null, currency: null, occasion: "birthday", statedAt: "2026-11-25T10:00:00Z" });
  const remaining = buildGiftBudgetMemory({ turns: [], stored: [birthdayClear, stored({ eventId: EV, occasion: "birthday", statedAt: "2026-11-21T10:00:00Z" }), stored({ occasion: "christmas", amount: 400, statedAt: "2026-11-21T10:00:00Z" })], currentOccasion: null, now: NOW });
  assert.deepEqual(remaining.map((entry) => entry.occasion), ["christmas"]);
  // A newer budget after the tombstone is used again.
  const renewed = buildGiftBudgetMemory({ turns: [{ id: "t3", userMessage: "бюджет 120 PLN", createdAt: "2026-11-27T10:00:00Z" }], stored: [tombstone], currentOccasion: null, now: NOW });
  assert.deepEqual(applicableGiftBudget(renewed), { amount: 120, currency: "PLN" });
});

test("C10. a superseded chat row keeps its source turn from being re-read under another scope", () => {
  // "бюджет 200" said in an event-scoped chat, later replaced by a page answer for that event.
  const turn = { id: "t-event", userMessage: "бюджет 200 PLN", createdAt: "2026-11-20T10:00:00Z" };
  const supersededChat = stored({ id: "s", kind: "superseded", amount: null, currency: null, source: "chat_message", sourceTurnId: "t-event", attribution: "explicit_scope", eventId: EV, statedAt: turn.createdAt });
  const page = stored({ id: "p", eventId: EV, amount: 250, statedAt: "2026-11-25T10:00:00Z" });
  const entries = buildGiftBudgetMemory({ turns: [turn], stored: [supersededChat, page], currentOccasion: null, now: NOW });
  assert.deepEqual(entries.map((entry) => entry.amount), [250], "the old 200 does not reappear as a general budget");
});

// ── Phase C.11: deleting the person (contract; SQL cascade tested on Postgres) ─

test("C11. the migration cascades budgets with the person, event, source turn and account", async () => {
  const sql = await readFile(new URL("../supabase/migrations/20261129120000_create_happy_gift_budgets.sql", import.meta.url), "utf8");
  assert.match(sql, /user_id uuid not null references auth\.users\(id\) on delete cascade/);
  assert.match(sql, /person_id uuid not null references public\.people\(id\) on delete cascade/);
  assert.match(sql, /event_id uuid references public\.events\(id\) on delete cascade/);
  assert.match(sql, /source_turn_id uuid references public\.happy_chat_turns\(id\) on delete cascade/);
  assert.match(sql, /revoke all on table public\.happy_gift_budgets from public, anon, authenticated, service_role;/);
  assert.match(sql, /grant select on table public\.happy_gift_budgets to authenticated;/);
  assert.doesNotMatch(sql, /grant[^;]*delete[^;]*to authenticated/i, "forget = tombstone RPC; erasure = cascades");
  assert.doesNotMatch(sql, /grant[^;]*(insert|update)[^;]*to authenticated/i, "no direct writes: only the RPC");
  assert.match(sql, /security definer\s+set search_path = ''/);
  assert.match(sql, /pg_advisory_xact_lock/);
});

// ── Phase C.12: ambiguous data asks ───────────────────────────────────────────

test("C12. a follow-up-attributed budget is never applied silently; ambiguous messages are skipped", () => {
  const followUp = stored({ source: "chat_message", sourceTurnId: "t5", attribution: "follow_up" });
  const entries = buildGiftBudgetMemory({ turns: [], stored: [followUp], currentOccasion: "birthday", now: NOW });
  assert.equal(entries[0].applicability, "confirm_person");
  assert.equal(applicableGiftBudget(entries), null);
  assert.match(formatGiftBudgetContext({ personName: "S", entries, currentOccasion: "birthday" }), /Ask in one short question whether this budget is for them/);
  assert.deepEqual(buildGiftBudgetMemory({ turns: [{ id: "x", userMessage: "для однієї 200 PLN, для іншої 500 PLN", createdAt: "2026-11-25T10:00:00Z" }], currentOccasion: null, now: NOW }), []);
  // An event-bound budget is not reused silently for a request without that event.
  const records = [stored({ id: "a", eventId: EV, occurrenceDate: "2027-03-04", validUntil: "2027-03-18" }), stored({ id: "b", amount: 300, statedAt: "2026-11-22T10:00:00Z" })];
  const general = buildGiftBudgetMemory({ turns: [], stored: records, currentOccasion: "birthday", now: NOW });
  assert.equal(general.find((entry) => entry.storedId === "a").applicability, "confirm_occasion");
  assert.deepEqual(applicableGiftBudget(general), { amount: 300, currency: "PLN" }, "the occasion-wide budget applies");
  // For that exact event the event budget wins over the occasion-wide one.
  const exact = buildGiftBudgetMemory({ turns: [], stored: records, currentOccasion: "birthday", currentEventId: EV, currentOccurrenceDate: "2027-03-04", now: NOW });
  assert.deepEqual(applicableGiftBudget(exact), { amount: 200, currency: "PLN" });
  // Without an occasion, an occasion budget is only offered for confirmation.
  assert.equal(applicableGiftBudget(buildGiftBudgetMemory({ turns: [], stored: records, currentOccasion: null, now: NOW })), null);
});

// ── Store adapter ─────────────────────────────────────────────────────────────

test("store: rows map strictly; malformed rows are dropped; the flag defaults to off", () => {
  assert.equal(isGiftBudgetStoreEnabled({}), false);
  assert.equal(isGiftBudgetStoreEnabled({ HAPPY_GIFT_BUDGET_STORE: "1" }), true);
  assert.equal(isGiftBudgetStoreEnabled({ HAPPY_GIFT_BUDGET_STORE: "true" }), false);
  const row = { id: "r", status: "active", amount_max: "200.00", amount_min: null, currency: "PLN", occasion: "birthday", event_id: null, occurrence_date: null, valid_until: null, source_type: "gift_page", source_turn_id: null, person_attribution: "explicit_scope", stated_at: "2026-11-20T10:00:00Z" };
  assert.equal(mapStoredGiftBudgetRow(row).amount, 200);
  assert.equal(mapStoredGiftBudgetRow({ ...row, status: "superseded" }), null, "a superseded page row is never kept");
  const supersededChat = mapStoredGiftBudgetRow({ ...row, status: "superseded", source_type: "chat_message", source_turn_id: "t1", person_attribution: "named_in_message" });
  assert.deepEqual([supersededChat.kind, supersededChat.amount], ["superseded", null]);
  assert.equal(mapStoredGiftBudgetRow({ ...row, person_attribution: "model" }), null);
  assert.equal(mapStoredGiftBudgetRow({ ...row, amount_max: null }), null);
  assert.equal(mapStoredGiftBudgetRow({ ...row, occasion: "unknown" }).occasion, null);
  assert.equal(mapStoredGiftBudgetRow({ ...row, status: "cleared", amount_max: null }).kind, "clear");
});

test("store: write validates ids and fails closed (null) on RPC errors; reads fail to []", async () => {
  const base = { personId: P1, statement: { amount: 10, minAmount: null, currency: "PLN", occasion: null }, occasion: null, eventId: null, occurrenceDate: null, statedAt: NOW.toISOString(), attribution: "named_in_message", source: "chat_message", sourceTurnId: TURN };
  assert.equal(await recordGiftBudget({ ...base, client: fakeClient(), personId: "not-a-uuid" }), null);
  assert.equal(await recordGiftBudget({ ...base, client: fakeClient(), eventId: "birthday-x:2027-03-04" }), null, "synthetic event ids are never sent as event_id");
  assert.equal(await recordGiftBudget({ ...base, client: fakeClient({ rpcError: { code: "P0002", message: "person not found" } }) }), null);
  assert.equal(typeof await recordGiftBudget({ ...base, client: fakeClient() }), "string");
  assert.deepEqual(await loadStoredGiftBudgets({ client: fakeClient({ readError: true }), userId: "u1", personId: P1 }), []);
  const memory = await loadPersonGiftBudgetMemory({ client: fakeClient({ readError: true }), userId: "u1", personId: P1, currentOccasion: null, includeStored: true });
  assert.deepEqual(memory, { entries: [], clearedAt: null });
});

test("route: chat budgets are recorded only for a server-attributed person, from user text, behind the flag", async () => {
  const route = await readFile(new URL("../src/app/api/ai-chat/route.ts", import.meta.url), "utf8");
  assert.match(route, /if \(savedTurn && turnPersonId && turnAttribution && isGiftBudgetStoreEnabled\(\)\)/);
  assert.match(route, /extractBudgetStatement\(preparedRequest\.message\)/, "user text only, never responseText");
  assert.doesNotMatch(route, /extractBudgetStatement\(responseText/);
  assert.match(route, /sourceTurnId: savedTurn\.id/);
  const gift = await readFile(new URL("../src/app/api/ai/gift-suggestions/route.ts", import.meta.url), "utf8");
  assert.match(gift, /budget: pageBudget\.budget,/, "the pipeline gets the server-decided budget, not body.budget");
  assert.doesNotMatch(gift, /budget: body\.budget/);
});

// ── Phase D: the server is the only authority for the person ──────────────────

const people = [
  { id: "p-anna", name: "Анна", relation: null, gender: "female" },
  { id: "p-petro", name: "Петро", relation: null, gender: "male" },
  { id: "p-mama", name: "Мама", relation: "parent", gender: "female" },
];
const request = (overrides = {}) => ({
  message: "що подарувати Анні?",
  locale: "uk",
  conversation: [],
  scope: { type: "global" },
  ...overrides,
  context: { people, activePerson: null, personResolutionStatus: "none", ...(overrides.context ?? {}) },
});

test("D1. a stale browser 'resolved' (another person) is ignored; the message decides", () => {
  const out = withServerPersonResolution(request({ context: { activePerson: people[1], personResolutionStatus: "resolved" } }), "global");
  assert.equal(out.request.context.activePerson.id, "p-anna");
  assert.equal(out.attribution, "named_in_message");
});

test("D2. switching from one person to another follows the newest named person", () => {
  const out = withServerPersonResolution(request({ message: "а Петру?", conversation: [{ role: "user", content: "що подарувати Анні?" }, { role: "assistant", content: "..." }] }), "global");
  assert.equal(out.request.context.activePerson.id, "p-petro");
  const follow = withServerPersonResolution(request({ message: "а щось дешевше?", conversation: [{ role: "user", content: "що подарувати Анні?" }, { role: "user", content: "а Петру?" }] }), "global");
  assert.equal(follow.request.context.activePerson.id, "p-petro");
  assert.equal(follow.attribution, "follow_up");
});

test("D3. a deleted or renamed person is not resolved from the old name; a foreign/nonexistent browser id is ignored", () => {
  const renamed = people.map((person) => (person.id === "p-anna" ? { ...person, name: "Ганна" } : person));
  const out = withServerPersonResolution(request({ context: { people: renamed } }), "global");
  assert.equal(out.request.context.activePerson, null);
  const foreign = withServerPersonResolution(request({ message: "привіт", context: { activePerson: { id: "someone-else", name: "X" }, personResolutionStatus: "resolved" } }), "global");
  assert.equal(foreign.request.context.activePerson, null);
  assert.equal(foreign.request.context.personResolutionStatus, "none");
  assert.equal(foreign.attribution, null);
});

test("D4/D5. a browser that was still loading (or hit eventsFailed) cannot block the server: 'ambiguous'/'none' are recomputed", () => {
  const out = withServerPersonResolution(request({ context: { personResolutionStatus: "ambiguous" } }), "global");
  assert.equal(out.request.context.activePerson.id, "p-anna", "browser 'ambiguous' from an empty list is not authoritative");
});

test("D6. several people in one message: ambiguous, nobody attributed", () => {
  const out = withServerPersonResolution(request({ message: "що подарувати Анні і Петру?" }), "global");
  assert.equal(out.request.context.personResolutionStatus, "ambiguous");
  assert.equal(out.request.context.activePerson, null);
  assert.equal(out.attribution, null);
});

test("D7/D9. follow-up without a name inherits within the window and is marked follow_up; an older topic does not leak", () => {
  const out = withServerPersonResolution(request({ message: "бюджет 200", conversation: [{ role: "user", content: "що подарувати Анні?" }] }), "global");
  assert.equal(out.attribution, "follow_up", "a budget from this turn needs confirmation (confirm_person)");
  const far = withServerPersonResolution(request({
    message: "бюджет 200",
    conversation: [{ role: "user", content: "що подарувати Анні?" }, ...Array.from({ length: 4 }, () => ({ role: "user", content: "яка погода завтра?" }))],
  }), "global");
  assert.equal(far.request.context.activePerson, null, "beyond the follow-up window nothing is inherited");
});

test("D8. a verified gift flow names the person even when the message does not", () => {
  const out = withServerPersonResolution(request({ message: "бюджет 200", context: { giftContext: { personId: "p-mama" } } }), "global");
  assert.equal(out.request.context.activePerson.id, "p-mama");
  assert.equal(out.attribution, "explicit_scope");
  const unknown = withServerPersonResolution(request({ message: "привіт", context: { giftContext: { personId: "not-owned" } } }), "global");
  assert.equal(unknown.request.context.activePerson, null, "a gift person outside the verified list is never trusted");
});

test("D. explicit scopes keep their server-verified person", () => {
  const out = withServerPersonResolution(request({ message: "що подарувати Петру?", context: { activePerson: people[0], personResolutionStatus: "resolved" } }), "person");
  assert.equal(out.request.context.activePerson.id, "p-anna");
  assert.equal(out.attribution, "explicit_scope");
});
