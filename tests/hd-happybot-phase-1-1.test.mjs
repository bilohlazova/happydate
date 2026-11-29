// HD-AUDIT Phase 1.1 (2026-11-28): findings of the independent review of the
// gift-URL / memory patch. Real modules; fakes only for storage and the provider.
import "./server-test-loader.mjs";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import {
  buildGiftSearchUrl,
  createAssistantLinkPolicy,
  createLinkGuardStream,
  guardAssistantLinks,
  isGiftSearchUrl,
  isGuardedBehaviorVersion,
} from "../src/lib/assistant/assistantLinkGuard.ts";
import { parseMessageLinks } from "../src/lib/assistant/messageLinks.ts";
import { extractAssistantGiftLinks } from "../src/lib/gifts/assistantGiftLinks.ts";
import { restoredAssistantText, turnBelongsToSegment, turnsToMessages } from "../src/lib/happybot/chatHistory.ts";
import { resolvePersonOnServer, FOLLOW_UP_WINDOW } from "../src/lib/assistant/serverPersonResolution.ts";
import { resolveChatPerson, chatPersonTestUtils } from "../src/lib/chat-person/resolveChatPerson.ts";
import { buildAssistantPeopleContext } from "../src/lib/assistant/peopleContext.ts";
import {
  BUDGET_PREFILTER_PG_REGEX,
  buildGiftBudgetMemory,
  extractBudgetStatement,
  extractBudgetStatements,
  isStatedBudgetAmount,
} from "../src/lib/assistant/giftBudgetMemory.ts";
import { withDefaultBudget, withoutUnstatedBudget } from "../src/lib/assistant/giftToolResult.ts";
import { MemoryAiBudget } from "../src/lib/assistant/aiBudget.ts";

// Server-only modules load after the test loader hook is registered.
const { loadPersonGiftBudgets } = await import("../src/lib/assistant/giftBudgetMemory.server.ts");
const { isProductSearchEnabled, attachProductOffers } = await import("../src/lib/gift-intelligence/giftProductSearch.server.ts");
const { withAiExecutionScope } = await import("../src/lib/assistant/aiExecution.server.ts");

const NOW = new Date("2026-11-28T12:00:00Z");
const hrefs = (text) => parseMessageLinks(text).filter((segment) => segment.type === "link").map((segment) => segment.href);
const minutes = (n) => new Date(Date.parse("2026-01-01T00:00:00Z") + n * 60_000).toISOString();

// HD-MEM-002: these environments have no happy_gift_budgets table (migration not
// deployed), which PostgREST reports as PGRST205; the loader then uses read-time budgets.
function missingBudgetTable() {
  const builder = {
    select() { return builder; }, eq() { return builder; }, in() { return builder; },
    order() { return builder; }, limit() { return builder; },
    then(resolve) { resolve({ data: null, error: { code: "PGRST205", message: "relation not found" } }); },
  };
  return builder;
}

function storage(rowsByTable, { failPrefilter = false, calls = [] } = {}) {
  return {
    calls,
    from(table) {
      if (table === "happy_gift_budgets") return missingBudgetTable();
      const filters = [];
      let failed = false;
      const builder = {
        select() { return builder; },
        eq(column, value) { filters.push(["eq", column, value]); return builder; },
        filter(column, op, value) { if (failPrefilter) failed = true; else filters.push([op, column, value]); return builder; },
        order() { return builder; },
        limit(count) {
          calls.push({ table, filters: [...filters], count });
          if (failed) return Promise.resolve({ data: null, error: { message: "rejected" } });
          const data = (rowsByTable[table] ?? [])
            .filter((row) => filters.every(([op, column, value]) => op === "imatch" ? new RegExp(value, "iu").test(row[column]) : row[column] === value))
            .sort((a, b) => b.created_at.localeCompare(a.created_at))
            .slice(0, count);
          return Promise.resolve({ data, error: null });
        },
      };
      return builder;
    },
  };
}

const PEOPLE = buildAssistantPeopleContext([
  { id: "mama", name: "Мама", relationLabel: null, relationKey: "parent", birthday: null, gender: "female" },
  { id: "anna", name: "Анна", relationLabel: null, relationKey: "close_friend", birthday: null, gender: "female" },
  { id: "petro", name: "Петро", relationLabel: null, relationKey: "friend", birthday: null, gender: "male" },
  { id: "piotr", name: "Piotr", relationLabel: null, relationKey: "work", birthday: null, gender: "male" },
  { id: "kasia", name: "Kasia", relationLabel: null, relationKey: "sibling", birthday: null, gender: "female" },
  { id: "igor", name: "Игорь", relationLabel: null, relationKey: "friend", birthday: null, gender: "male" },
]);

// ── 1 / 2 / 3: budget lifetime, cross-chat, cross-device ─────────────────────

test("1. a budget survives 50, 100 and 500 later messages about the same person (server prefilter)", async () => {
  for (const later of [50, 100, 500]) {
    const rows = [{ id: "b", user_id: "u", person_id: "mama", user_message: "Для мами бюджет 200 PLN", created_at: minutes(0) }];
    for (let index = 1; index <= later; index += 1) {
      rows.push({ id: `m${index}`, user_id: "u", person_id: "mama", user_message: `вона любить квіти, варіант ${index}`, created_at: minutes(index) });
    }
    const entries = await loadPersonGiftBudgets({ client: storage({ happy_chat_turns: rows, person_happy_conversations: [] }), userId: "u", personId: "mama", currentOccasion: null, now: new Date(minutes(later + 60)) });
    assert.deepEqual(entries.map((entry) => [entry.amount, entry.currency, entry.sourceTurnId, entry.memoryType, entry.source]), [[200, "PLN", "b", "gift_budget", "user_message"]], `${later} later messages`);
  }
});

test("1b. documented limit: if the prefilter is rejected, the unfiltered fallback reads the newest 200 messages only", async () => {
  const rows = [{ id: "b", user_id: "u", person_id: "mama", user_message: "бюджет 200 PLN", created_at: minutes(0) }];
  for (let index = 1; index <= 250; index += 1) rows.push({ id: `m${index}`, user_id: "u", person_id: "mama", user_message: "інше", created_at: minutes(index) });
  const calls = [];
  const entries = await loadPersonGiftBudgets({ client: storage({ happy_chat_turns: rows }, { failPrefilter: true, calls }), userId: "u", personId: "mama", currentOccasion: null, now: new Date(minutes(300)) });
  assert.deepEqual(entries, [], "the budget is older than the fallback window");
  assert.ok(calls.some((call) => call.count === 200), "fallback window");
});

test("1c. the server prefilter is a superset of everything the extractor reads", () => {
  const prefilter = new RegExp(BUDGET_PREFILTER_PG_REGEX, "iu");
  const corpus = [
    "бюджет 300", "Для Анни бюджет — 200 PLN", "budżet do 150 zł", "BUDŻET 150 ZŁ", "up to $50", "under 40 dollars", "€40-60 на Різдво",
    "до 1 000 грн", "не більше 500 гривень", "nie więcej niż 100 zł", "höchstens 30 Euro", "bis zu 25 €", "не больше 2000 рублей и 30 евро",
    "в межах 300 злотих", "w granicach 200 zł", "максимум 400", "max 300", "maks 250", "£20", "30 GBP", "50 CHF", "1000 Kč", "500 гривен",
    "без бюджету", "no budget", "bez budżetu", "kein Budget", "забудь про бюджет",
  ];
  for (const text of corpus) {
    const readable = extractBudgetStatements(text).length > 0 || extractBudgetStatement(text) === "clear";
    if (readable) assert.ok(prefilter.test(text), `prefilter misses: ${text}`);
  }
});

test("2/3. budgets from any chat surface (global, person page, gift flow) and any device are one memory", async () => {
  const rows = {
    happy_chat_turns: [
      { id: "g", user_id: "u", person_id: "mama", scope: "global", user_message: "бюджет 200 PLN", created_at: "2026-11-20T10:00:00Z" },
      { id: "e", user_id: "u", person_id: "mama", scope: "event", user_message: "на день народження до 300 PLN", created_at: "2026-11-21T10:00:00Z" },
    ],
    person_happy_conversations: [{ id: "l", user_id: "u", person_id: "mama", user_message: "на Різдво бюджет 150 PLN", created_at: "2026-11-22T10:00:00Z" }],
  };
  const entries = await loadPersonGiftBudgets({ client: storage(rows), userId: "u", personId: "mama", currentOccasion: "birthday", now: NOW });
  assert.deepEqual(entries.map((entry) => [entry.occasion, entry.amount, entry.applicability]), [
    ["birthday", 300, "applies"], [null, 200, "confirm_occasion"], ["christmas", 150, "other_occasion"],
  ]);
});

// ── 4 / 5 / 6 / 7: person resolution ─────────────────────────────────────────

test("4/5. names resolve in five languages and their case forms", () => {
  const cases = [
    ["Порадь подарунок для Анни", "anna"], ["Анні сподобається?", "anna"], ["Хочу здивувати Анну", "anna"], ["з Анною", "anna"],
    ["подарок для Анны", "anna"], ["подарок Анне", "anna"], ["с Анной", "anna"],
    ["подарунок для Петра", "petro"], ["Петрові на іменини", "petro"], ["з Петром", "petro"],
    ["prezent dla Piotra", "piotr"], ["Piotrowi się spodoba", "piotr"], ["z Piotrem", "piotr"],
    ["prezent dla Kasi", "kasia"], ["dla Kasię?", "kasia"], ["z Kasią", "kasia"],
    ["подарок для Игоря", "igor"], ["Игорю на день рождения", "igor"], ["с Игорем", "igor"],
    ["Geschenk für Kasias Geburtstag", "kasia"], ["gift for Piotr's birthday", "piotr"],
    ["що подарувати мамі", "mama"], ["dla mamy", "mama"], ["for my mom", "mama"], ["für meine Mutter", "mama"], ["маме", "mama"],
  ];
  for (const [message, expected] of cases) {
    assert.equal(resolveChatPerson({ userMessage: message, people: PEOPLE }).personId, expected, message);
  }
  assert.ok(chatPersonTestUtils.ukrainianFirstNameForms("Петро").includes("петрові"));
});

test("6. same names and family roles are never merged", () => {
  const twoAnnas = buildAssistantPeopleContext([
    { id: "a1", name: "Анна", relationLabel: null, relationKey: "close_friend", birthday: null, gender: "female" },
    { id: "a2", name: "Анна Коваль", relationLabel: null, relationKey: "work", birthday: null, gender: "female" },
  ]);
  assert.equal(resolveChatPerson({ userMessage: "подарунок для Анни", people: twoAnnas }).status, "ambiguous");
  const twoParents = buildAssistantPeopleContext([
    { id: "m", name: "Olena", relationLabel: null, relationKey: "parent", birthday: null, gender: "female" },
    { id: "m2", name: "Halyna", relationLabel: null, relationKey: "parent", birthday: null, gender: null },
    { id: "d", name: "Ihor", relationLabel: null, relationKey: "parent", birthday: null, gender: "male" },
  ]);
  assert.equal(resolveChatPerson({ userMessage: "подарунок для мами", people: twoParents }).status, "ambiguous", "two possible mothers");
  assert.equal(resolveChatPerson({ userMessage: "подарунок для тата", people: twoParents }).status, "ambiguous", "unknown gender may be the father");
  assert.equal(resolveChatPerson({ userMessage: "подарунок для тата", people: twoParents.filter((p) => p.id !== "m2") }).personId, "d");
});

test("7. follow-ups without a name inherit the last named person; another name or ambiguity stops it", () => {
  const conversation = (texts) => texts.flatMap((text) => [{ role: "user", content: text }, { role: "assistant", content: "Анна — гарна ідея, ось варіанти" }]);
  assert.deepEqual(resolvePersonOnServer({ message: "а що ще?", conversation: conversation(["Порадь подарунок для мами"]), people: PEOPLE }), { status: "resolved", personId: "mama", via: "follow_up" });
  assert.deepEqual(resolvePersonOnServer({ message: "а дешевше?", conversation: conversation(["для мами", "а для Петра?"]), people: PEOPLE }), { status: "resolved", personId: "petro", via: "follow_up" });
  assert.deepEqual(resolvePersonOnServer({ message: "ок", conversation: conversation(["для Анни"]), people: buildAssistantPeopleContext([
    { id: "a1", name: "Анна", relationLabel: null, relationKey: null, birthday: null, gender: null },
    { id: "a2", name: "Анна Б", relationLabel: null, relationKey: null, birthday: null, gender: null },
  ]) }), { status: "ambiguous" });
  const far = ["для мами", ...Array.from({ length: FOLLOW_UP_WINDOW }, (_, index) => `ще ${index}`)];
  assert.deepEqual(resolvePersonOnServer({ message: "ок", conversation: conversation(far), people: PEOPLE }), { status: "none" }, "outside the window");
  assert.deepEqual(resolvePersonOnServer({ message: "мама", conversation: [], people: [] }), { status: "none" }, "no verified people, no guess");
});

test("7b. the server alone resolves the global chat's person over its own verified people (HD-MEM-002 Phase D)", async () => {
  const route = await readFile(new URL("../src/app/api/ai-chat/route.ts", import.meta.url), "utf8");
  const resolver = await readFile(new URL("../src/lib/assistant/serverPersonResolution.ts", import.meta.url), "utf8");
  assert.match(route, /withServerPersonResolution\(\s*buildVerifiedAssistantRequest\(/, "runs on the server-verified projection");
  assert.match(resolver, /if \(scopeType !== "global"\) \{/, "explicit scopes keep their verified person");
  assert.match(resolver, /const people = request\.context\.people;/, "server-verified people only");
  assert.doesNotMatch(resolver, /personResolutionStatus !== "none"\) return request/, "a browser status no longer short-circuits the server");
});

// ── 8 / 9 / 10: occasions, ranges, currencies; no invented budget ───────────

test("9/10. ranges and currency changes; the newest statement for the occasion wins", () => {
  assert.deepEqual(extractBudgetStatement("від 200 до 300 грн"), { amount: 300, minAmount: 200, currency: "UAH", occasion: null });
  assert.deepEqual(extractBudgetStatement("200-300 PLN"), { amount: 300, minAmount: 200, currency: "PLN", occasion: null });
  const entries = buildGiftBudgetMemory({ turns: [
    { userMessage: "бюджет 200 PLN", createdAt: "2026-11-20T10:00:00Z" },
    { userMessage: "краще в євро: бюджет 50 EUR", createdAt: "2026-11-25T10:00:00Z" },
  ], currentOccasion: null, now: NOW });
  assert.deepEqual(entries.map((entry) => [entry.amount, entry.currency]), [[50, "EUR"]]);
});

test("a price next to the budget does not hide the budget; two real budgets stay ambiguous", () => {
  assert.deepEqual(extractBudgetStatement("бачила крем за 89 zł, але бюджет 200 zł"), { amount: 200, minAmount: null, currency: "PLN", occasion: null });
  assert.equal(extractBudgetStatement("для Анни 200 PLN, для Петра 500 PLN"), null);
});

test("17. deletion semantics: 'forget the budget' supersedes; erased or person-deleted turns take the budget with them", async () => {
  const turns = [
    { userMessage: "на день народження бюджет 500 PLN", createdAt: "2026-11-20T10:00:00Z" },
    { userMessage: "бюджет 200 PLN", createdAt: "2026-11-21T10:00:00Z" },
    { userMessage: "забудь про бюджет", createdAt: "2026-11-22T10:00:00Z" },
  ];
  assert.deepEqual(buildGiftBudgetMemory({ turns, currentOccasion: null, now: NOW }), []);
  assert.deepEqual(buildGiftBudgetMemory({ turns: [...turns, { userMessage: "бюджет 250 PLN", createdAt: "2026-11-23T10:00:00Z" }], currentOccasion: null, now: NOW }).map((entry) => entry.amount), [250]);
  const birthdayOnly = buildGiftBudgetMemory({ turns: [turns[0], turns[1], { userMessage: "на день народження без бюджету", createdAt: "2026-11-22T10:00:00Z" }], currentOccasion: null, now: NOW });
  assert.deepEqual(birthdayOnly.map((entry) => entry.amount), [200], "only the birthday budget is cleared");
  const migration = await readFile(new URL("../supabase/migrations/20261122120000_create_happy_conversation_memory.sql", import.meta.url), "utf8");
  assert.match(migration, /person_id uuid references public\.people\(id\) on delete cascade/, "deleting a person deletes the turns, so no unattributed leftovers");
});

test("no budget known: a model-invented budget is dropped, a stated one is kept", () => {
  const isStated = (amount) => isStatedBudgetAmount(amount, { userTexts: ["Порадь подарунок для мами, до 1 000 грн"], entries: [] });
  assert.deepEqual(withoutUnstatedBudget({ budget_amount: 500, budget_currency: "UAH" }, isStated), { budget_amount: null, budget_currency: null });
  assert.deepEqual(withoutUnstatedBudget({ budget_amount: 1000, budget_currency: "UAH" }, isStated), { budget_amount: 1000, budget_currency: "UAH" });
  const none = (amount) => isStatedBudgetAmount(amount, { userTexts: ["Порадь подарунок для мами"], entries: [] });
  assert.deepEqual(withDefaultBudget(withoutUnstatedBudget({ budget_amount: 150, budget_currency: "PLN" }, none), null), { budget_amount: null, budget_currency: null });
});

// ── 11 / 12: historical URLs, saved links, provenance ───────────────────────

test("11. restored legacy replies no longer carry invented URLs; guarded replies are restored verbatim", () => {
  const legacy = { userMessage: "свічка для мами, ось мій https://shop.example/moj", happyResponse: "1. **[Крем](https://www.alphashop.example/swieca-sojowa-lawenda-200-g)** 2. Твій: https://shop.example/moj", behaviorVersion: "assistant-2026-11-22.3" };
  const restored = restoredAssistantText(legacy, "uk");
  assert.equal(restored.includes("alphashop.example/swieca"), false);
  assert.ok(hrefs(restored).includes("https://shop.example/moj"), "the user's own link stays");
  assert.deepEqual(extractAssistantGiftLinks(restored), ["https://shop.example/moj"], "no invented URL is offered for saving again");
  const fresh = { ...legacy, happyResponse: "[Шукати: Крем](https://www.google.com/search?tbm=shop&q=Крем)", behaviorVersion: "assistant-2026-11-28.1" };
  assert.equal(restoredAssistantText(fresh, "uk"), fresh.happyResponse);
  assert.equal(isGuardedBehaviorVersion(null), false);
  assert.equal(isGuardedBehaviorVersion("garbage"), false);
  const messages = turnsToMessages([{ id: "t", userId: "u", personId: null, scope: "global", createdAt: "2026-11-27T00:00:00Z", ...legacy }], "uk");
  assert.equal(messages[1].content, restored);
});

test("history: a global chat attributed to a person stays in the global history; gift-flow (event) chats do not", async () => {
  const global = { kind: "global" };
  const base = { id: "t", userId: "u", userMessage: "q", happyResponse: "a", createdAt: "2026-11-28T00:00:00Z" };
  assert.ok(turnBelongsToSegment({ ...base, scope: "global", personId: "mama", behaviorVersion: "assistant-2026-11-28.1" }, global, "u"));
  assert.ok(!turnBelongsToSegment({ ...base, scope: "global", personId: "mama", behaviorVersion: "assistant-2026-11-22.3" }, global, "u"), "legacy row may be a gift chat");
  assert.ok(!turnBelongsToSegment({ ...base, scope: "global", personId: "mama" }, global, "u"), "unknown version");
  assert.ok(!turnBelongsToSegment({ ...base, scope: "event", personId: "mama" }, global, "u"));
  const route = await readFile(new URL("../src/app/api/ai-chat/route.ts", import.meta.url), "utf8");
  assert.match(route, /isGiftFlowRequest \? "event" : "global"/);
  const client = await readFile(new URL("../src/lib/happybot/chatHistoryClient.ts", import.meta.url), "utf8");
  assert.match(client, /behavior_version/);
  assert.match(client, /\.eq\("user_id", input\.ownerId\)/, "owner filter stays");
});

test("12. saved and search-sourced links stay links but are never presented as checked products", () => {
  const saved = "https://www.savedshop.example/zestaw-do-malowania/";
  const offer = "https://www.offershop.example/zestaw,p123";
  const policy = createAssistantLinkPolicy({ locale: "uk", savedUrls: [saved] });
  policy.allow([offer]);
  const once = guardAssistantLinks(`Збережене: ${saved} і **[Зестав](${offer})** і [x](${saved})`, policy).text;
  assert.match(once, /\[savedshop\.example · збережене вами, не перевірене\]\(https:\/\/www\.savedshop\.example\/zestaw-do-malowania\/\)/);
  assert.match(once, /\[Зестав · знайдено пошуком, ціну й наявність не перевірено\]/);
  assert.deepEqual(hrefs(once), [saved, offer, saved], "URLs are byte-identical");
  assert.equal(guardAssistantLinks(once, policy).text, once, "idempotent");
  assert.deepEqual(extractAssistantGiftLinks(once), [saved, offer]);
  // A saved URL is user-owned evidence only when the user typed it; then no note is added.
  const typed = createAssistantLinkPolicy({ locale: "en", userMessages: [saved], savedUrls: [saved] });
  assert.equal(guardAssistantLinks(saved, typed).text, saved);
});

test("12b. streamed annotations equal one-shot annotations", () => {
  const policy = createAssistantLinkPolicy({ locale: "pl", savedUrls: ["https://www.savedshop.example/zestaw-do-malowania/"] });
  const text = "Twój zapisany link: https://www.savedshop.example/zestaw-do-malowania/ oraz **[Krem](https://fake.example/krem-do-rak)** koniec";
  const expected = guardAssistantLinks(text, policy).text;
  for (let size = 1; size <= 9; size += 1) {
    const stream = createLinkGuardStream(policy);
    let out = "";
    for (let index = 0; index < text.length; index += size) out += stream.push(text.slice(index, index + size));
    assert.equal(out + stream.flush(), expected, `chunk ${size}`);
  }
});

test("one parser: a URL the user typed in markdown is recognised as theirs", () => {
  const policy = createAssistantLinkPolicy({ locale: "en", userMessages: ["what about **https://shop.example/a**?"] });
  assert.equal(policy.originOf("https://shop.example/a"), "user_provided");
  assert.equal(guardAssistantLinks("Sure: https://shop.example/a.", policy).text, "Sure: https://shop.example/a.");
});

test("model-written search links are rebuilt: no private names, no extra parameters", () => {
  const policy = createAssistantLinkPolicy({ locale: "uk", privateNames: ["Анна"] });
  const out = guardAssistantLinks("[Пошук](https://www.google.com/search?q=подарунок+для+Анни&tbm=shop&sa=X&ved=abc)", policy).text;
  const [href] = hrefs(out);
  assert.equal(isGiftSearchUrl(href), true);
  assert.deepEqual([...new URL(href).searchParams.keys()], ["tbm", "q"]);
  assert.equal(new URL(href).searchParams.get("q"), "подарунок для");
  assert.equal(guardAssistantLinks(out, policy).text, out);
});

test("URL encoding, redirects-in-path and markdown edge cases", () => {
  const offer = "https://sklep.example/zażółć-gęślą?id=1";
  const policy = createAssistantLinkPolicy({ locale: "pl", offerUrls: [offer] });
  assert.equal(policy.originOf("https://sklep.example/za%C5%BC%C3%B3%C5%82%C4%87-g%C4%99%C5%9Bl%C4%85?id=1"), "search_sourced", "percent-encoded form is the same URL");
  assert.equal(policy.originOf("https://sklep.example/zażółć-gęślą?id=2"), null);
  // A redirector on an evidenced host is still only that exact URL; its target is never followed or trusted.
  assert.equal(policy.isAllowed("https://sklep.example/redirect?to=https://evil.example"), false);
  const tricky = [
    "[Ref][1]\n\n[1]: https://fake.example/item-123",
    "<a href=\"https://fake.example/a\">x</a>",
    "[[Duży] zestaw](https://fake.example/zestaw-duzy)",
    "![img](https://fake.example/img.png)",
    "https://fake.example/a)https://fake.example/b",
  ];
  for (const text of tricky) {
    const guarded = guardAssistantLinks(text, policy).text;
    assert.equal(/fake\.example/.test(hrefs(guarded).join(" ")), false, text);
  }
  assert.equal(new URL(buildGiftSearchUrl("a&b=c#d")).searchParams.get("q"), "a&b=c#d", "query is encoded, never parsed as parameters");
});

// ── 13 / 14 / 15: product search states ───────────────────────────────────────

const ideas = [{ title: "Zestaw do haftu", why: "x", category: "experience", estimatedPrice: 100, currency: "PLN", confidence: "medium", cautions: [] }];

test("13. product search disabled: no provider call, ideas unchanged, no offer URL", async () => {
  assert.equal(isProductSearchEnabled({}), false);
  assert.equal(isProductSearchEnabled({ GIFT_PRODUCT_SEARCH: "true" }), false);
  assert.equal(isProductSearchEnabled({ GIFT_PRODUCT_SEARCH: "1" }), true);
  const previous = { key: process.env.OPENAI_API_KEY, flag: process.env.GIFT_PRODUCT_SEARCH };
  process.env.OPENAI_API_KEY = "sk-test-never-used";
  delete process.env.GIFT_PRODUCT_SEARCH;
  try {
    const result = await attachProductOffers({ suggestions: ideas, budget: { amount: 200, currency: "PLN" }, locale: "pl" });
    assert.equal(result.skipped, true);
    assert.equal(result.suggestions[0].offer, undefined);
  } finally {
    if (previous.key === undefined) delete process.env.OPENAI_API_KEY; else process.env.OPENAI_API_KEY = previous.key;
    if (previous.flag === undefined) delete process.env.GIFT_PRODUCT_SEARCH; else process.env.GIFT_PRODUCT_SEARCH = previous.flag;
  }
});

async function withSearchEnabled(run) {
  const previous = { key: process.env.OPENAI_API_KEY, flag: process.env.GIFT_PRODUCT_SEARCH };
  process.env.OPENAI_API_KEY = "sk-test-never-used";
  process.env.GIFT_PRODUCT_SEARCH = "1";
  try { return await run(); } finally {
    if (previous.key === undefined) delete process.env.OPENAI_API_KEY; else process.env.OPENAI_API_KEY = previous.key;
    if (previous.flag === undefined) delete process.env.GIFT_PRODUCT_SEARCH; else process.env.GIFT_PRODUCT_SEARCH = previous.flag;
  }
}

test("14. product search unavailable (no verified identity / infrastructure): ideas returned without offers, no provider call", async () => {
  const warn = console.warn; console.warn = () => undefined;
  try {
    const result = await withSearchEnabled(() => attachProductOffers({ suggestions: ideas, budget: { amount: 200, currency: "PLN" }, locale: "pl" }));
    assert.deepEqual(result.suggestions.map((idea) => idea.offer), [undefined]);
    assert.equal(result.found, 0);
  } finally { console.warn = warn; }
});

test("15. product search budget exhausted: denied before any provider call, ideas still returned", async () => {
  const warn = console.warn; console.warn = () => undefined;
  try {
    const budget = new MemoryAiBudget(0.0001, () => NOW);
    const limiter = { check: async () => ({ allowed: true, remaining: 1, resetAt: Date.now() + 1000 }) };
    const result = await withSearchEnabled(() => withAiExecutionScope({ kind: "authenticated", key: "user-a" },
      () => attachProductOffers({ suggestions: ideas, budget: { amount: 200, currency: "PLN" }, locale: "pl" }), { budget, limiter }));
    assert.equal(result.found, 0);
    assert.equal(result.suggestions[0].title, "Zestaw do haftu");
  } finally { console.warn = warn; }
});

test("search reservation covers the per-call fee AND the 8 000-token search content block", async () => {
  const source = await readFile(new URL("../src/lib/gift-intelligence/giftProductSearch.server.ts", import.meta.url), "utf8");
  assert.match(source, /SEARCH_CALL_COST_UNITS = SEARCH_FEE_UNITS_PER_CALL \+ SEARCH_CONTENT_TOKENS_PER_CALL/);
  assert.match(source, /SEARCH_CONTENT_TOKENS_PER_CALL = 8_000/);
});

// ── 16: isolation ─────────────────────────────────────────────────────────────

test("16. cross-user isolation: storage reads are owner- and person-scoped; history drops foreign rows", async () => {
  const rows = { happy_chat_turns: [
    { id: "a", user_id: "user-a", person_id: "mama", user_message: "бюджет 200 PLN", created_at: "2026-11-27T00:00:00Z" },
    { id: "b", user_id: "user-b", person_id: "mama", user_message: "бюджет 9999 PLN", created_at: "2026-11-28T00:00:00Z" },
  ], person_happy_conversations: [] };
  const calls = [];
  const entries = await loadPersonGiftBudgets({ client: storage(rows, { calls }), userId: "user-a", personId: "mama", currentOccasion: null, now: NOW });
  assert.deepEqual(entries.map((entry) => entry.amount), [200]);
  for (const call of calls) assert.deepEqual(call.filters.slice(0, 2), [["eq", "user_id", "user-a"], ["eq", "person_id", "mama"]]);
  assert.ok(!turnBelongsToSegment({ id: "x", userId: "user-b", personId: null, scope: "global", userMessage: "q", happyResponse: "a", createdAt: "2026-11-28" }, { kind: "global" }, "user-a"));
  assert.deepEqual(resolvePersonOnServer({ message: "для мами", conversation: [], people: [] }), { status: "none" }, "server resolution sees only the owner's verified people");
});
