// HD-AUDIT (2026-11-28): ISSUE-01 gift URLs and ISSUE-02 HappyBot memory.
// Real behaviour of the shared modules; the only fakes are the provider stream
// and an in-memory Supabase query builder that records every filter.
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
  queryFromUrlPath,
  safeLinkCut,
} from "../src/lib/assistant/assistantLinkGuard.ts";
import { parseMessageLinks, tokenizeMessageLinks } from "../src/lib/assistant/messageLinks.ts";
import { extractAssistantGiftLinks } from "../src/lib/gifts/assistantGiftLinks.ts";
import { offerUrlsFromGiftToolResult, withDefaultBudget } from "../src/lib/assistant/giftToolResult.ts";
import { createAssistantChatResponse } from "../src/lib/assistant/chatServer.ts";
import { formatConversationMemoryContext, redactUrlsForMemory, selectPersonHistoryForPrompt } from "../src/lib/assistant/conversationMemory.ts";
import {
  applicableGiftBudget,
  buildGiftBudgetMemory,
  detectGiftOccasion,
  extractBudgetStatements,
  formatGiftBudgetContext,
} from "../src/lib/assistant/giftBudgetMemory.ts";
import { resolveChatPerson } from "../src/lib/chat-person/resolveChatPerson.ts";
import { buildAssistantPeopleContext } from "../src/lib/assistant/peopleContext.ts";
import { validateGiftOffers } from "../src/lib/gift-intelligence/giftOffers.ts";

// Synthetic model-invented product URLs (reserved .example hosts). Product search
// is off, so the model may type URLs like these: shop-like paths, placeholder
// ids, none of them evidenced by the user, saved links or a search offer.
const INVENTED = [
  "https://www.alphashop.example/swieca-sojowa-lawenda-200-g",
  "https://betamarket.example/oferta/zestaw-farb-akwarelowych-24-kolory-90000000001",
  "https://gammashop.example/chashka-keramichna-350ml/p123456/",
  "https://deltashop.example/chashka/kavova/p1345667/",
  "https://epsilonshop.example/kovdra-150x200-vovna/p27735418/",
];

function hrefs(text) {
  return parseMessageLinks(text).filter((segment) => segment.type === "link").map((segment) => segment.href);
}

function seeded(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 2 ** 32;
  };
}

// ───────────────────────────── ISSUE-01 ─────────────────────────────

test("AC-06: model-invented product URLs never stay links; each becomes a labelled search link", () => {
  const policy = createAssistantLinkPolicy({ locale: "uk" });
  const text = INVENTED.map((url, index) => (index % 2 ? `Ось: ${url}.` : `**[Набір ${index}](${url})**`)).join("\n");
  const guarded = guardAssistantLinks(text, policy);
  assert.equal(guarded.replaced, INVENTED.length);
  assert.equal(guarded.kept, 0);
  for (const url of INVENTED) assert.equal(guarded.text.includes(url), false, url);
  for (const href of hrefs(guarded.text)) assert.equal(isGiftSearchUrl(href), true, href);
  assert.match(guarded.text, /\[Шукати: Набір 0\]\(https:\/\/www\.google\.com\/search\?tbm=shop&q=/);
  // Idempotent: the stored text passes through the guard unchanged on the next turn.
  assert.equal(guardAssistantLinks(guarded.text, policy).text, guarded.text);
});

test("AC-01/AC-03: evidenced URLs (offer, saved, user-typed) stay exactly as written", () => {
  const offer = "https://www.offershop.example/zestaw-do-haftu-krzyzykowego,p1234567890,zabawki-p";
  const saved = "https://www.savedshop.example/zestaw-do-malowania/";
  const typed = "https://shop.example.pl/moj-wybor?id=7";
  const policy = createAssistantLinkPolicy({ locale: "pl", userMessages: [`patrz ${typed}`], savedUrls: [saved] });
  policy.allow(offerUrlsFromGiftToolResult(JSON.stringify({ ideas: [{ title: "Haft", offer: { url: offer } }, { title: "x", offer: null }] })));
  const text = `1. **[Zestaw do haftu](${offer})**\n2. Zapisany: ${saved}\n3. Twój: ${typed}, oraz ${INVENTED[0]}`;
  const guarded = guardAssistantLinks(text, policy);
  assert.equal(guarded.kept, 3);
  assert.equal(guarded.replaced, 1);
  assert.deepEqual(hrefs(guarded.text).slice(0, 3), [offer, saved, typed].map((url) => new URL(url).toString()));
  // Exact match only: another page of the same shop is not evidenced.
  assert.equal(policy.isAllowed("https://www.offershop.example/inny-produkt,p1"), false);
  assert.equal(policy.isAllowed(`${offer}#reviews`), true);
});

test("AC-07: unsafe schemes and credential URLs are never links, before or after the guard", () => {
  const policy = createAssistantLinkPolicy({ locale: "en", userMessages: ["http://shop.example/insecure"] });
  const text = "[x](javascript:alert(1)) [y](data:text/html,<b>) https://bank.example@evil.test/a http://shop.example/insecure vbscript:msgbox";
  const guarded = guardAssistantLinks(text, policy).text;
  for (const href of hrefs(guarded)) {
    assert.equal(new URL(href).protocol, "https:");
    assert.equal(isGiftSearchUrl(href), true, "plain http is never evidence, even when typed by the user");
  }
  assert.equal(hrefs(guarded).some((href) => href.startsWith("javascript:") || href.startsWith("data:")), false);
  assert.equal(guarded.includes("javascript:alert(1)"), true, "unsafe text stays inert text");
});

test("search links carry product words, never personal context, and are bounded", () => {
  assert.equal(queryFromUrlPath(INVENTED[2]), "chashka keramichna 350ml gammashop");
  assert.equal(queryFromUrlPath("https://example.com/p123456"), "");
  const url = new URL(buildGiftSearchUrl("x".repeat(500)));
  assert.equal(url.hostname, "www.google.com");
  assert.equal(url.searchParams.get("tbm"), "shop");
  const guarded = guardAssistantLinks(`[${"Подарунок ".repeat(40)}](https://fake.example/a)`, createAssistantLinkPolicy({ locale: "uk" })).text;
  const query = new URL(hrefs(guarded)[0]).searchParams.get("q");
  assert.ok(query.length <= 120);
  // Nothing searchable: plain shop name, no link at all.
  assert.deepEqual(hrefs(guardAssistantLinks("https://fake.example/p999999", createAssistantLinkPolicy({ locale: "uk" })).text), []);
});

test("privacy: the user's people's names never travel in a search link", () => {
  const policy = createAssistantLinkPolicy({ locale: "uk", privateNames: ["Анна Коваль", "Olena"] });
  const guarded = guardAssistantLinks("[Набір для вишивання для Анни Коваль](https://fake.example/a) і [Krem dla Oleny](https://fake.example/b)", policy).text;
  const queries = hrefs(guarded).map((href) => new URL(href).searchParams.get("q"));
  assert.deepEqual(queries, ["Набір для вишивання для", "Krem dla"]);
  assert.equal(/Анн|Коваль|Olen/i.test(guarded.replace(/\[Шукати:[^\]]*\]/g, "")), false);
});

test("streamed guard output equals one-shot guard for 3000 random chunkings", () => {
  const policy = createAssistantLinkPolicy({ locale: "uk", savedUrls: ["https://www.savedshop.example/zestaw-do-malowania/"] });
  const text = [
    "Ідеї для мами:",
    `1. **[Свічка з лавандою](${INVENTED[0]})** — ніжний.`,
    `2. Фарби (${INVENTED[1]}).`,
    "3. Збережене: https://www.savedshop.example/zestaw-do-malowania/",
    `4. [Ковдра [велика]](${INVENTED[4]}) і https://pl.wikipedia.org/wiki/Haft_(rzemiosło) кінець`,
  ].join("\n");
  const expected = guardAssistantLinks(text, policy).text;
  const random = seeded(42);
  for (let trial = 0; trial < 3000; trial += 1) {
    const stream = createLinkGuardStream(policy);
    let out = "";
    for (let index = 0; index < text.length;) {
      const size = 1 + Math.floor(random() * 16);
      out += stream.push(text.slice(index, index + size));
      index += size;
    }
    out += stream.flush();
    assert.equal(out, expected, `trial ${trial}`);
  }
});

test("the stream hold-back is bounded for pathological text", () => {
  const huge = `[${"a".repeat(10_000)}`;
  assert.ok(huge.length - safeLinkCut(huge, false) <= 2_400);
  const stream = createLinkGuardStream(createAssistantLinkPolicy({ locale: "en" }));
  let out = "";
  for (let index = 0; index < 50_000; index += 1000) out += stream.push("x".repeat(1000));
  assert.ok(out.length >= 47_000, "text keeps flowing without whitespace");
  assert.equal(out + stream.flush(), "x".repeat(50_000));
});

test("AC-02/AC-06 end-to-end: chat server streams and stores only guarded text", async () => {
  let stored = null;
  const body = { message: "Порадь подарунок для мами", locale: "uk", conversation: [], context: { userName: null, insight: null, events: [] } };
  const pieces = ["1. **[Свічка](https://www.alpha", "shop.example/swieca-sojowa-lawenda-200-g)** ", "і https://gammashop.example/chashka-kera", "michna-350ml/p123456/ — гарно."];
  const response = await createAssistantChatResponse(body, async () => ({
    stream: (async function* () { for (const piece of pieces) yield piece; })(),
  }), { onCompleted: async (_request, text) => { stored = text; } });
  const streamed = await response.text();
  assert.equal(streamed, stored, "browser and happy_chat_turns get the same text");
  assert.equal(streamed.includes("alphashop.example/swieca"), false);
  assert.equal(streamed.includes("p123456"), false);
  assert.equal(hrefs(streamed).every(isGiftSearchUrl), true);
  assert.equal(hrefs(streamed).length, 2);
});

test("AC-03: the save card stores exactly the URL the user saw (one parser)", () => {
  const real = "https://www.savedshop.example/zestaw-do-malowania/";
  const variants = [
    `**[Zestaw](${real})**`, `**${real}**`, `${real}*`, "`" + real + "`", `(${real}).`,
    `«${real}»`, `${real}…`, `[Zestaw](${real} "tytuł")`, `<${real}>`, `“${real}”`,
  ];
  for (const variant of variants) {
    const rendered = hrefs(variant);
    assert.deepEqual(extractAssistantGiftLinks(variant), rendered, variant);
    assert.deepEqual(rendered, [real], variant);
  }
  assert.deepEqual(extractAssistantGiftLinks("https://pl.wikipedia.org/wiki/Foo_(bar)"), ["https://pl.wikipedia.org/wiki/Foo_(bar)"]);
  // Search links are not products and are never offered for saving.
  assert.deepEqual(extractAssistantGiftLinks(`[Szukaj: krem](${buildGiftSearchUrl("krem")})`), []);
});

test("tokenizer exposes raw tokens without changing the rendered segments", () => {
  const text = "a **[L](https://x.example/p)** b https://y.example/q.";
  const tokens = tokenizeMessageLinks(text).filter((token) => token.type === "link");
  assert.deepEqual(tokens.map((token) => token.raw), ["[L](https://x.example/p)", "https://y.example/q"]);
  assert.deepEqual(parseMessageLinks(text).find((segment) => segment.type === "link"), { type: "link", href: "https://x.example/p", label: "L" });
});

test("product search evidence stays exact-URL only (PR #30 core carried forward)", () => {
  const base = { ideaTitles: ["Haft"], budget: { amount: null, currency: null } };
  const raw = [{ ideaTitle: "Haft", productName: "Zestaw", merchant: "Shop", url: "https://shop.example/invented-path", price: 10, currency: "PLN" }];
  assert.equal(validateGiftOffers({ ...base, offers: raw, citedUrls: ["https://shop.example/real-page"] }).byIdeaKey.size, 0, "same host, other path");
  assert.equal(validateGiftOffers({ ...base, offers: raw, citedUrls: [] }).byIdeaKey.size, 0, "no citations: nothing is trusted");
  assert.equal(validateGiftOffers({ ...base, offers: raw, citedUrls: ["https://shop.example/invented-path"] }).byIdeaKey.size, 1);
});

test("memory context no longer replays invented URLs to the model", () => {
  assert.equal(redactUrlsForMemory(`Ось ${INVENTED[0]} і [x](${INVENTED[2]})`), "Ось [link: alphashop.example] і [x]([link: gammashop.example])");
  const block = formatConversationMemoryContext({
    summaries: [],
    recentTurns: [{ id: "t1", personId: null, scope: "global", userMessage: "свічка для мами", happyResponse: `Купи тут ${INVENTED[0]}`, createdAt: "2026-11-27T10:00:00Z" }],
  });
  assert.equal(block.includes("https://"), false);
  const history = selectPersonHistoryForPrompt({ current: [{ id: "a", userMessage: "u", happyResponse: INVENTED[1], createdAt: "2026-11-27" }], legacy: [] });
  assert.equal(history[0].happyResponse.includes("https://"), false);
});

test("prompt and tool contract forbid composing URLs and no longer claim verification", async () => {
  const contract = await readFile(new URL("../src/lib/assistant/chatContract.ts", import.meta.url), "utf8");
  assert.match(contract, /Never compose, guess or complete a product, shop or search URL yourself/);
  const tool = await readFile(new URL("../src/lib/assistant/giftTool.server.ts", import.meta.url), "utf8");
  assert.doesNotMatch(tool, /is a real product page found by live web search/);
  const route = await readFile(new URL("../src/app/api/ai-chat/route.ts", import.meta.url), "utf8");
  assert.match(route, /linkPolicy\?\.allow\(offerUrlsFromGiftToolResult\(giftResult\)\)/);
  assert.match(route, /savedUrls: serverSavedGiftLinks\.map/);
});

// ───────────────────────────── ISSUE-02 ─────────────────────────────

const PEOPLE = buildAssistantPeopleContext([
  { id: "mom", name: "Olena", relationLabel: "Mama", relationKey: "parent", birthday: null, gender: "female" },
  { id: "dad", name: "Ihor", relationLabel: "Tata", relationKey: "parent", birthday: null, gender: "male" },
  { id: "anna", name: "Анна", relationLabel: null, relationKey: "close_friend", birthday: null, gender: "female" },
  { id: "petro", name: "Петро", relationLabel: null, relationKey: "friend", birthday: null, gender: "male" },
]);

test("relation words in five languages resolve to the person with that relation key (and gender)", () => {
  for (const message of ["Порадь подарунок для мами", "Prezent dla mamy", "gift for my mom", "мама любить вишивання", "Geschenk für meine Mutter", "подарок маме"]) {
    assert.deepEqual(resolveChatPerson({ userMessage: message, people: PEOPLE }), { status: "resolved", personId: "mom", matchedBy: "relation" }, message);
  }
  for (const message of ["подарунок для тата", "prezent dla taty", "gift for dad"]) {
    assert.equal(resolveChatPerson({ userMessage: message, people: PEOPLE }).personId, "dad", message);
  }
  assert.equal(resolveChatPerson({ userMessage: "подарунок батькам", people: PEOPLE }).status, "ambiguous");
  // A name always wins over a relation word.
  assert.equal(resolveChatPerson({ userMessage: "Для Анни, як для мами", people: PEOPLE }).personId, "anna");
});

test("Scenario H: two people with the same first name are never merged", () => {
  const twoAnnas = buildAssistantPeopleContext([
    { id: "anna-1", name: "Анна", relationLabel: null, relationKey: "close_friend", birthday: null, gender: "female" },
    { id: "anna-2", name: "Анна Коваль", relationLabel: null, relationKey: "work", birthday: null, gender: "female" },
  ]);
  assert.deepEqual(resolveChatPerson({ userMessage: "Для Анни бюджет на подарунок — 200 PLN", people: twoAnnas }), { status: "ambiguous", personId: null, matchedBy: "name" });
  assert.equal(resolveChatPerson({ userMessage: "Подарунок для Анни Коваль", people: twoAnnas }).personId, "anna-2");
});

test("budget statements: amount, currency, range and occasion; quantities and times are not money", () => {
  assert.deepEqual(extractBudgetStatements("Для Анни бюджет на подарунок — 200 PLN"), [{ amount: 200, minAmount: null, currency: "PLN", occasion: null }]);
  assert.deepEqual(extractBudgetStatements("budżet do 150 zł na urodziny"), [{ amount: 150, minAmount: null, currency: "PLN", occasion: "birthday" }]);
  assert.deepEqual(extractBudgetStatements("€40-60 на Різдво"), [{ amount: 60, minAmount: 40, currency: "EUR", occasion: "christmas" }]);
  assert.deepEqual(extractBudgetStatements("Подарунок до 1 000 грн"), [{ amount: 1000, minAmount: null, currency: "UAH", occasion: null }]);
  assert.deepEqual(extractBudgetStatements("бюджет 300"), [{ amount: 300, minAmount: null, currency: null, occasion: null }]);
  for (const text of ["крем 75 ml і 3 книги", "нагадай до 18:00", "У 2024 році дарували набір", "їй 30 років"]) {
    assert.deepEqual(extractBudgetStatements(text), [], text);
  }
  assert.equal(detectGiftOccasion("на день народження мами"), "birthday");
});

const NOW = new Date("2026-11-28T12:00:00Z");

test("Scenario A: a budget stated earlier is applied in a new session (and passed to the gift tool)", () => {
  const entries = buildGiftBudgetMemory({ turns: [{ userMessage: "Для Анни бюджет на подарунок — 200 PLN", createdAt: "2026-11-20T10:00:00Z" }], currentOccasion: null, now: NOW });
  assert.deepEqual(applicableGiftBudget(entries), { amount: 200, currency: "PLN" });
  const block = formatGiftBudgetContext({ personName: "Анна", entries, currentOccasion: null });
  assert.match(block, /up to 200 PLN — no occasion named — said by the user on 2026-11-20\. APPLIES/);
  assert.match(block, /never a permanent fact/);
  assert.deepEqual(withDefaultBudget({ occasion: null, budget_amount: null, budget_currency: null }, { amount: 200, currency: "PLN" }),
    { occasion: null, budget_amount: 200, budget_currency: "PLN" });
  // A budget from the current message (model argument) always wins.
  assert.deepEqual(withDefaultBudget({ budget_amount: 150, budget_currency: "PLN" }, { amount: 200, currency: "PLN" }), { budget_amount: 150, budget_currency: "PLN" });
});

test("Scenario C: the newest statement supersedes the older one", () => {
  const entries = buildGiftBudgetMemory({ turns: [
    { userMessage: "Для Анни бюджет 200 PLN", createdAt: "2026-11-20T10:00:00Z" },
    { userMessage: "Змінюю: для Анни бюджет 300 PLN", createdAt: "2026-11-25T10:00:00Z" },
  ], currentOccasion: null, now: NOW });
  assert.equal(entries.length, 1);
  assert.equal(entries[0].amount, 300);
  assert.equal(formatGiftBudgetContext({ personName: "Анна", entries, currentOccasion: null }).includes("200"), false);
});

test("Scenario E: a birthday budget is not silently reused for Christmas; stale or currency-less budgets are confirmed", () => {
  const turns = [{ userMessage: "На день народження бюджет 500 PLN", createdAt: "2026-10-01T10:00:00Z" }];
  assert.deepEqual(applicableGiftBudget(buildGiftBudgetMemory({ turns, currentOccasion: "birthday", now: NOW })), { amount: 500, currency: "PLN" });
  const christmas = buildGiftBudgetMemory({ turns, currentOccasion: "christmas", now: NOW });
  assert.equal(christmas[0].applicability, "other_occasion");
  assert.equal(applicableGiftBudget(christmas), null);
  assert.equal(buildGiftBudgetMemory({ turns, currentOccasion: null, now: NOW })[0].applicability, "confirm_occasion");
  assert.equal(buildGiftBudgetMemory({ turns: [{ userMessage: "бюджет 200 PLN", createdAt: "2026-01-01T00:00:00Z" }], currentOccasion: null, now: NOW })[0].applicability, "stale");
  assert.equal(buildGiftBudgetMemory({ turns: [{ userMessage: "бюджет 200", createdAt: "2026-11-27T00:00:00Z" }], currentOccasion: null, now: NOW })[0].applicability, "currency_unknown");
  // Several amounts in one message: not guessed.
  assert.deepEqual(buildGiftBudgetMemory({ turns: [{ userMessage: "для Анни 200 PLN, для Петра 500 PLN", createdAt: "2026-11-27T00:00:00Z" }], currentOccasion: null, now: NOW }), []);
});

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

function fakeClient(rowsByTable, calls, failImatch = false) {
  return {
    from(table) {
      if (table === "happy_gift_budgets") return missingBudgetTable();
      const filters = [];
      const builder = {
        select() { return builder; },
        eq(column, value) { filters.push(["eq", column, value]); return builder; },
        is(column, value) { filters.push(["is", column, value]); return builder; },
        filter(column, op, value) {
          if (failImatch) { builder.failed = true; return builder; }
          filters.push([op, column, value]); return builder;
        },
        order() { return builder; },
        limit(count) {
          calls.push({ table, filters: [...filters], count });
          if (builder.failed) return Promise.resolve({ data: null, error: { message: "operator imatch rejected" } });
          const rows = (rowsByTable[table] ?? [])
            .filter((row) => filters.every(([op, column, value]) => op === "imatch" ? new RegExp(value, "iu").test(row[column]) : row[column] === value))
            .sort((a, b) => b.created_at.localeCompare(a.created_at))
            .slice(0, count);
          return Promise.resolve({ data: rows, error: null });
        },
      };
      return builder;
    },
  };
}

test("Scenarios B, D, F, G: budgets load per user AND per person through the RLS client, from storage, with no cache", async () => {
  const { loadPersonGiftBudgets: loadPersonGiftBudgetsForTest } = await import("../src/lib/assistant/giftBudgetMemory.server.ts");
  const rows = {
    happy_chat_turns: [
      { user_id: "user-a", person_id: "anna", user_message: "Для Анни бюджет 200 PLN", created_at: "2026-11-20T10:00:00Z" },
      { user_id: "user-a", person_id: "petro", user_message: "Для Петра бюджет 500 PLN", created_at: "2026-11-21T10:00:00Z" },
      { user_id: "user-b", person_id: "anna", user_message: "бюджет 9999 PLN", created_at: "2026-11-26T10:00:00Z" },
      { user_id: "user-a", person_id: null, user_message: "бюджет 777 PLN", created_at: "2026-11-27T10:00:00Z" },
    ],
    person_happy_conversations: [],
  };
  const calls = [];
  // D: a brand-new session has an empty live conversation; memory comes from storage only.
  const anna = await loadPersonGiftBudgetsForTest({ client: fakeClient(rows, calls), userId: "user-a", personId: "anna", currentOccasion: null, now: NOW });
  assert.deepEqual(anna.map((entry) => entry.amount), [200], "B/F: not Petro's 500, not user B's 9999, not the unattributed 777");
  for (const call of calls) {
    assert.deepEqual(call.filters.slice(0, 2), [["eq", "user_id", "user-a"], ["eq", "person_id", "anna"]], call.table);
  }
  const petro = await loadPersonGiftBudgetsForTest({ client: fakeClient(rows, []), userId: "user-a", personId: "petro", currentOccasion: null, now: NOW });
  assert.deepEqual(petro.map((entry) => entry.amount), [500]);
  // G: after the user erases the conversation the budget is gone on the very next request.
  const erased = await loadPersonGiftBudgetsForTest({ client: fakeClient({ happy_chat_turns: [], person_happy_conversations: [] }, []), userId: "user-a", personId: "anna", currentOccasion: null, now: NOW });
  assert.deepEqual(erased, []);
  // Storage failure degrades to "no budget" (the bot asks) instead of failing the chat.
  const broken = { from() { throw new Error("db down"); } };
  assert.deepEqual(await loadPersonGiftBudgetsForTest({ client: broken, userId: "user-a", personId: "anna", currentOccasion: null, now: NOW }), []);
});

test("budget loader never uses the service role", async () => {
  const source = await readFile(new URL("../src/lib/assistant/giftBudgetMemory.server.ts", import.meta.url), "utf8");
  assert.doesNotMatch(source, /SERVICE_ROLE|createClient\(/);
  const route = await readFile(new URL("../src/app/api/ai-chat/route.ts", import.meta.url), "utf8");
  assert.match(route, /loadPersonGiftBudgetMemory\(\{ client: rlsSession\.client, userId: identity\.userId, personId: active\.id/);
  const store = await readFile(new URL("../src/lib/assistant/giftBudgetStore.server.ts", import.meta.url), "utf8");
  assert.doesNotMatch(store, /SERVICE_ROLE|createClient\(|adminClient/, "the HD-MEM-002 store uses the caller's RLS client only");
});

test("HD-MEM-001: while a person is active, unattributed exchanges are shown, labelled, never as that person's facts", () => {
  const block = formatConversationMemoryContext({
    summaries: [],
    recentTurns: [],
    activePersonName: "Olena",
    unattributedTurns: [
      { id: "u1", personId: null, scope: "global", userMessage: "бюджет 1000 грн", happyResponse: "Добре", createdAt: "2026-11-26T10:00:00Z" },
      { id: "x", personId: "petro", scope: "global", userMessage: "Петру 500", happyResponse: "Ок", createdAt: "2026-11-26T11:00:00Z" },
    ],
  });
  assert.match(block, /no person was identified \(they may or may not be about Olena\)/);
  assert.match(block, /ask the user in one short question to confirm before using it/);
  assert.match(block, /бюджет 1000 грн/);
  assert.equal(block.includes("Петру 500"), false, "another person's turn is never shown as unattributed");
});

test("route keeps person turns in the profile and adds unattributed turns only while a person is active", async () => {
  const route = await readFile(new URL("../src/app/api/ai-chat/route.ts", import.meta.url), "utf8");
  assert.match(route, /includeRecentTurns: !active,\s*includeUnattributedTurns: Boolean\(active\)/);
  const server = await readFile(new URL("../src/lib/assistant/conversationMemory.server.ts", import.meta.url), "utf8");
  assert.match(server, /\.eq\("user_id", input\.userId\)\.is\("person_id", null\)/);
});
