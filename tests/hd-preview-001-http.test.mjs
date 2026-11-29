// HD-PREVIEW-001: the real /api/ai-chat POST handler, end to end, with every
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
const OUT_DIR = join(ROOT, "node_modules", ".cache", "hd-preview-001");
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

let route;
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
async function run({ env = {}, bearer = null, dataApi = () => Response.json([]), upstash = null }) {
  const saved = Object.fromEntries(MANAGED.map((key) => [key, process.env[key]]));
  for (const key of MANAGED) delete process.env[key];
  Object.assign(process.env, BASE_ENV, env);
  const calls = { provider: 0, auth: 0, dataApi: 0, upstash: 0, upstashBudget: 0, dataPaths: [] };
  const previousFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const request = input instanceof Request ? input : new Request(String(input), init);
    const url = new URL(request.url);
    if (url.hostname === "api.openai.com") {
      calls.provider += 1;
      const chunk = (content) => `data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", created: 0, model: "gpt-4.1-mini", choices: [{ index: 0, delta: { content }, finish_reason: null }] })}\n\n`;
      const usage = `data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", created: 0, model: "gpt-4.1-mini", choices: [], usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 } })}\n\n`;
      return new Response(`${chunk("Hello ")}${chunk("guest")}${usage}data: [DONE]\n\n`, { headers: { "Content-Type": "text/event-stream" } });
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
      body: JSON.stringify({ message: "Hi Happy", locale: "en", conversation: [], scope: { type: "global" }, context: { userName: null, insight: null, events: [] } }),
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

test("guest (no session): normal reply, unchanged", async () => {
  aiBudget = await import("../src/lib/assistant/aiBudget.ts");
  const result = await run({ bearer: null });
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.equal(result.body, "Hello guest");
  assert.equal(result.calls.provider, 1);
  assert.equal(result.calls.auth, 0);
});

const NO_AI = (result, label) => {
  assert.equal(result.calls.provider, 0, `${label}: no AI egress`);
  assert.equal(result.calls.reservations, 0, `${label}: no daily-budget reservation`);
  assert.equal(result.calls.upstashBudget, 0, `${label}: no Upstash budget reservation`);
  assert.notEqual(result.body, "Hello guest", `${label}: no guest reply`);
};

test("signed-in, service role missing: 503 memory_unavailable before limiter, budget and AI", async () => {
  const result = await run({ bearer: "synthetic-session" });
  assert.equal(result.status, 503);
  assert.deepEqual(result.body, { error: "memory_unavailable" }, "a code only; no configuration names or values");
  assert.equal(result.calls.auth, 1, "the session was verified first");
  assert.equal(result.calls.dataApi, 0);
  NO_AI(result, "missing service role");
});

test("signed-in, invalid server key (Data API rejects it): 503, no guest downgrade", async () => {
  const result = await run({ bearer: "synthetic-session", env: { SUPABASE_SERVICE_ROLE_KEY: "synthetic-invalid-key" }, dataApi: () => Response.json({ message: "Invalid API key" }, { status: 401 }) });
  assert.equal(result.status, 503, JSON.stringify(result.body));
  assert.deepEqual(result.body, { error: "service_unavailable" });
  NO_AI(result, "invalid key");
});

test("signed-in, context loading fails (Data API 500): 503, no guest downgrade", async () => {
  const result = await run({ bearer: "synthetic-session", env: { SUPABASE_SERVICE_ROLE_KEY: "synthetic-service-role" }, dataApi: () => Response.json({ message: "synthetic failure" }, { status: 500 }) });
  assert.equal(result.status, 503, JSON.stringify(result.body));
  assert.deepEqual(result.body, { error: "service_unavailable" });
  assert.ok(result.calls.dataApi > 0, "context loading was attempted");
  NO_AI(result, "context failure");
});

test("signed-in, database unreachable (network error): 503, no guest downgrade", async () => {
  const result = await run({ bearer: "synthetic-session", env: { SUPABASE_SERVICE_ROLE_KEY: "synthetic-service-role" }, dataApi: () => { throw new TypeError("fetch failed"); } });
  assert.equal(result.status, 503, JSON.stringify(result.body));
  assert.deepEqual(result.body, { error: "service_unavailable" });
  NO_AI(result, "database unreachable");
});

const PREVIEW = {
  NODE_ENV: "production", VERCEL: "1", VERCEL_ENV: "preview", VERCEL_TARGET_ENV: "preview", VERCEL_GIT_COMMIT_SHA: "0123456789abcdef0123456789abcdef01234567",
  UPSTASH_REDIS_REST_URL: UPSTASH, UPSTASH_REDIS_REST_TOKEN: "synthetic-token", OPENAI_DAILY_BUDGET_USD: "0.1",
};

test("SEC-01 Preview, service role missing: 503 memory_unavailable with zero Upstash use (no session attempt consumed)", async () => {
  const result = await run({ bearer: "synthetic-session", env: { ...PREVIEW, HAPPYDATE_AI_TEST_SESSION_ID: "sec01-hd-preview-001-synthetic" } });
  assert.equal(result.status, 503);
  assert.deepEqual(result.body, { error: "memory_unavailable" });
  assert.equal(result.calls.upstash, 0, "no rate limiter, budget or hosted-session call");
  NO_AI(result, "preview without service role");
});

test("SEC-01 Preview without a hosted session id still fails closed (unchanged)", async () => {
  const result = await run({ bearer: null, env: PREVIEW });
  assert.equal(result.status, 503);
  assert.deepEqual(result.body, { error: "service_unavailable" });
  assert.equal(result.calls.provider, 0);
  assert.equal(result.calls.upstash, 0);
});

test("SEC-01 egress kill switch still wins for guests (unchanged)", async () => {
  const result = await run({ bearer: null, env: { SEC01_DENY_AI_EGRESS: "1" } });
  assert.notEqual(result.status, 200);
  assert.equal(result.calls.provider, 0);
});

test("signed-in with a healthy context: normal reply and the turn is saved (unchanged)", async () => {
  const inserts = [];
  const result = await run({
    bearer: "synthetic-session",
    env: { SUPABASE_SERVICE_ROLE_KEY: "synthetic-service-role" },
    dataApi: async (request) => {
      const url = new URL(request.url);
      const wantsObject = (request.headers.get("accept") ?? "").includes("vnd.pgrst.object");
      if (request.method === "POST") {
        inserts.push(url.pathname);
        return Response.json(wantsObject ? { id: "44444444-4444-4444-8444-444444444444", created_at: new Date().toISOString() } : [{ id: "44444444-4444-4444-8444-444444444444", created_at: new Date().toISOString() }], { status: 201 });
      }
      return wantsObject ? Response.json({ message: "no rows", code: "PGRST116" }, { status: 406 }) : Response.json([]);
    },
  });
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.equal(result.body, "Hello guest", "the provider's reply streams through");
  assert.equal(result.calls.provider, 1);
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.ok(inserts.includes("/rest/v1/happy_chat_turns"), `the turn is persisted (${inserts.join(",")})`);
});
