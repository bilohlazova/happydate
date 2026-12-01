// Product continuation: the real /api/ai-chat POST handler, end to end, with every
// outbound request intercepted (Supabase Auth/Data API, Upstash, OpenAI).
// The route is bundled with esbuild because Node's type stripping cannot load
// it (type-only imports, parameter properties); the bundle is the same source.
// Synthetic data only; no network is reached.
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";
import { build } from "esbuild";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const OUT_DIR = join(ROOT, "node_modules", ".cache", "gift-shopping-http");
const USER = "33333333-3333-4333-8333-333333333333";
const SUPABASE = "https://synthetic-project.supabase.invalid";
const UPSTASH = "https://synthetic-upstash.invalid";

const BASE_ENV = {
  NEXT_PUBLIC_SUPABASE_URL: SUPABASE,
  NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY: "sb_publishable_synthetic",
  OPENAI_API_KEY: "sk-synthetic-never-sent",
};
const MANAGED = ["NODE_ENV", "VERCEL", "VERCEL_ENV", "VERCEL_TARGET_ENV", "VERCEL_GIT_COMMIT_SHA", "HAPPYDATE_AI_TEST_SESSION_ID", "SEC01_DENY_AI_EGRESS",
  "UPSTASH_REDIS_REST_URL", "UPSTASH_REDIS_REST_TOKEN", "OPENAI_DAILY_BUDGET_USD", "SUPABASE_SERVICE_ROLE_KEY", ...Object.keys(BASE_ENV)];

const PERSON = "11111111-1111-4111-8111-111111111111";
let route;
let lookupInputs = [];
globalThis.__giftLookupInputs = lookupInputs;
let aiBudget;

test("bundle the real chat route", async () => {
  mkdirSync(OUT_DIR, { recursive: true });
  const outfile = join(OUT_DIR, "route.mjs");
  await build({
    entryPoints: [join(ROOT, "src/app/api/ai-chat/route.ts")],
    outfile, bundle: true, platform: "node", format: "esm", target: "node22", logLevel: "silent",
    packages: "external",
    plugins: [{
      name: "happydate-resolve",
      setup(b) {
        b.onResolve({ filter: /^server-only$/ }, () => ({ path: "server-only", namespace: "empty" }));
        b.onLoad({ filter: /.*/, namespace: "empty" }, () => ({ contents: "export default {};", loader: "js" }));
        // One budget module instance shared with the test, to count reservations.
        b.onResolve({ filter: /(^@\/lib\/assistant|^\.)\/aiBudget(\.ts)?$/ }, () => ({ path: pathToFileURL(join(ROOT, "src/lib/assistant/aiBudget.ts")).href, external: true }));
        b.onResolve({ filter: /giftTool\.server$/ }, () => ({ path: "gift-tool", namespace: "gift-fixture" }));
        b.onLoad({ filter: /.*/, namespace: "gift-fixture" }, () => ({ contents: `
          export const SUGGEST_GIFTS_TOOL_NAME="suggest_gifts";
          export const SUGGEST_GIFTS_TOOL={type:"function",function:{name:"suggest_gifts",parameters:{type:"object"}}};
          export const parseSuggestGiftsArgs=JSON.parse;
          export async function runSuggestGiftsTool(input){globalThis.__giftLookupInputs.push(input);return globalThis.__giftLookupResult;}
        `, loader: "js" }));
        b.onResolve({ filter: /^@\// }, (args) => b.resolve(`./${args.path.slice(2)}`, { resolveDir: join(ROOT, "src"), kind: args.kind }));
        b.onResolve({ filter: /^next\/(server|headers|cache)$/ }, (args) => ({ path: `${args.path}.js`, external: true }));
      },
    }],
  });
  // Some modules read the public Supabase settings when they load.
  for (const [key, value] of Object.entries(BASE_ENV)) process.env[key] ??= value;
  route = await import(pathToFileURL(outfile).href);
  aiBudget = await import("../src/lib/assistant/aiBudget.ts");
  assert.equal(typeof route.POST, "function");
});

/**
 * Runs one POST with the given environment and outbound behaviour. Returns the
 * HTTP response and what left the server.
 */
async function run({ message, conversation, action = "suggest_gifts", reply = "Добре, змінимо тему.", numbers = [], dataApi = (request) => Response.json(new URL(request.url).pathname.endsWith("/people") ? [{ id: PERSON, user_id: USER, name: "Мама", relation_key: "parent", birthday: null, gender: "female" }] : []), env = { SUPABASE_SERVICE_ROLE_KEY: "synthetic-service-role" }, bearer = "synthetic-session", upstash = null }) {
  const saved = Object.fromEntries(MANAGED.map((key) => [key, process.env[key]]));
  for (const key of MANAGED) delete process.env[key];
  Object.assign(process.env, BASE_ENV, env);
  const calls = { payloads: [], provider: 0, auth: 0, dataApi: 0, upstash: 0, upstashBudget: 0, dataPaths: [] };
  const previousFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const request = input instanceof Request ? input : new Request(String(input), init);
    const url = new URL(request.url);
    if (url.hostname === "api.openai.com") {
      calls.provider += 1;
      const payload = JSON.parse(await request.text()); calls.payloads.push(payload);
      const args = action === "suggest_gifts" ? {idea_source:"previous_list",previous_idea_numbers:numbers,occasion:null,budget_amount:500,budget_currency:"PLN"} : {reply};
      const chunk = { id:"c",object:"chat.completion.chunk",created:0,model:"gpt-4.1-mini",choices:[{index:0,delta:{tool_calls:[{index:0,id:"call-1",type:"function",function:{name:action,arguments:JSON.stringify(args)}}]},finish_reason:null}] };
      const usage = { id:"c",object:"chat.completion.chunk",created:0,model:"gpt-4.1-mini",choices:[],usage:{prompt_tokens:100,completion_tokens:30,total_tokens:130} };
      return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: ${JSON.stringify(usage)}\n\ndata: [DONE]\n\n`,{headers:{"Content-Type":"text/event-stream"}});
    }
    if (url.origin === SUPABASE && url.pathname === "/auth/v1/user") {
      calls.auth += 1;
      return Response.json({ id: USER, aud: "authenticated", role: "authenticated", email: "synthetic@example.test", app_metadata: {}, user_metadata: {}, created_at: "2026-01-01T00:00:00Z" });
    }
    if (url.origin === SUPABASE) {
      calls.dataApi += 1;
      calls.dataPaths.push(url.pathname.split("/").slice(0, 4).join("/"));
      return dataApi(request);
    }
    if (url.origin === UPSTASH) {
      calls.upstash += 1;
      const body = await request.text();
      if (body.includes("ai:daily-cost")) calls.upstashBudget += 1;
      return upstash ? upstash(body) : Response.json({ error: "synthetic upstash unavailable" }, { status: 500 });
    }
    throw new Error(`unexpected outbound request to ${url.origin}`);
  };
  const reserve = aiBudget.MemoryAiBudget.prototype.reserve;
  let reservations = 0;
  aiBudget.MemoryAiBudget.prototype.reserve = function (...args) { reservations += 1; return reserve.apply(this, args); };
  const quiet = { warn: console.warn, error: console.error, info: console.info, log: console.log };
  console.warn = console.error = console.info = console.log = () => undefined;
  try {
    const response = await route.POST(new Request("http://localhost/api/ai-chat", {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-forwarded-for": "198.51.100.7", ...(bearer ? { Authorization: `Bearer ${bearer}` } : {}) },
      body: JSON.stringify({ message, locale: "uk", conversation, scope: { type: "person", personId: PERSON }, context: { userName: null, insight: null, events: [] } }),
    }));
    const text = await response.text();
    let body = null;
    try { body = JSON.parse(text); } catch { body = text; }
    return { status: response.status, body, calls: { ...calls, reservations } };
  } finally {
    Object.assign(console, quiet);
    aiBudget.MemoryAiBudget.prototype.reserve = reserve;
    globalThis.fetch = previousFetch;
    for (const key of MANAGED) { if (saved[key] === undefined) delete process.env[key]; else process.env[key] = saved[key]; }
  }
}


const previousList="1. Набір для вишивки — Хобі мами.\n2. Органайзер для ниток — Зручне зберігання.\n3. Лампа для рукоділля — Освітлення.\n4. Книга з технік вишивання — Нові техніки.\n5. П\'яльця — Для нового проєкту.\nМожу знайти конкретні свіжі посилання. Хочете?";
const conversation=[{role:"user",content:"Подарунок для мами, бюджет 500 PLN"},{role:"assistant",content:previousList}];
function fixture(numbers=[1,2,3,4,5]){return JSON.stringify({ideas:numbers.map(i=>({title:`Ідея ${i}`,why:"Причина вибору",offers:[{productName:`Товар ${i}`,url:`https://shop.test/product-${i}`,imageUrl:`/api/gift-product-image?url=image${i}&sig=synthetic`,price:100,currency:"PLN"}]}))});}
for(const message of ["давай","Була б рада побачити ці речі","А які конкретно ти обрав би?","Можеш уже показати їх мені","Так, допоможи, будь ласка"]){
  test(`real HTTP handler executes the semantic product action for: ${message}`,async()=>{
    lookupInputs.length=0; globalThis.__giftLookupResult=fixture();
    const result=await run({message,conversation});
    assert.equal(result.status,200,JSON.stringify(result.body));
    assert.equal(result.calls.provider,1,"one semantic decision, no second prose round");
    assert.equal(result.calls.payloads[0].tool_choice,"required");
    assert.ok(result.calls.payloads[0].messages.some(x=>x.role==="assistant"&&x.content.includes("Книга з технік")),"the model sees the preceding choices");
    assert.equal(lookupInputs.length,1);
    assert.equal(lookupInputs[0].personId,PERSON);
    assert.equal(lookupInputs[0].args.budget_amount,500);
    assert.equal(lookupInputs[0].requestedIdeas.length,5);
    assert.equal((result.body.match(/\[!\[/g)??[]).length,5);
    assert.match(result.body,/Варіант 5/);
    assert.doesNotMatch(result.body,/можу знайти|якщо хочеш/i);
  });
}
test("refusal stays a normal contextual reply and does not search",async()=>{
  lookupInputs.length=0;
  const result=await run({message:"Зараз не хочу нічого купувати, поговорімо",conversation,action:"respond_to_user"});
  assert.equal(result.status,200,JSON.stringify(result.body));
  assert.equal(result.body,"Добре, змінимо тему.");
  assert.equal(lookupInputs.length,0);
});
test("the fourth option stays the fourth option instead of becoming a new list",async()=>{
  lookupInputs.length=0;globalThis.__giftLookupResult=fixture([4]);
  const result=await run({message:"Мені сподобався четвертий варіант",conversation,numbers:[4]});
  assert.equal(result.status,200,JSON.stringify(result.body));
  assert.equal(lookupInputs[0].requestedIdeas[0].title,"Книга з технік вишивання");
  assert.equal(lookupInputs[0].requestedIdeas.length,1);
});
test("search failure is explicit and never becomes another generic gift list",async()=>{
  lookupInputs.length=0;globalThis.__giftLookupResult=JSON.stringify({ideas:[]});
  const result=await run({message:"Я хотіла б подивитися",conversation});
  assert.equal(result.status,200,JSON.stringify(result.body));
  assert.match(result.body,/Не вдалося зараз підтвердити/);
  assert.equal(result.calls.provider,1);
  assert.doesNotMatch(result.body,/Варіант 1|можу знайти/);
});

test("erased conversation cannot be reintroduced through a previous-list request",async()=>{
  lookupInputs.length=0;globalThis.__giftLookupResult=fixture();
  const result=await run({message:"Покажи їх",conversation,dataApi:(request)=>{
    const path=new URL(request.url).pathname;
    return Response.json(path.endsWith("/people")?[{id:PERSON,user_id:USER,name:"Мама",relation_key:"parent",birthday:null,gender:"female"}]:path.endsWith("/happy_memory_epochs")?[{generation:1}]:[]);
  }});
  assert.equal(result.status,200,JSON.stringify(result.body));
  assert.equal(lookupInputs[0].requestedIdeas.length,0);
  assert.ok(!result.calls.payloads[0].messages.some(x=>x.role==="assistant"&&x.content.includes("Книга з технік")));
});
