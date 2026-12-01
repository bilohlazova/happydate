import { aiExecutionFailureResponse } from "./aiExecutionError.ts";
import { ASSISTANT_CHAT_CONFIG, type AssistantIdentityKind } from "./chatConfig.ts";
import type { AssistantChatRequest, AssistantConversationItem } from "./chatContract.ts";
import { buildAssistantSystemPrompt, formatAssistantContext, formatAssistantPetContext, parseAssistantChatRequest } from "./chatContract.ts";
import type { AssistantRateLimiter } from "./rateLimiter.ts";
import { logAiUsageEvent, logOperationalError, logOperationalWarning } from "../observability/safeLogger.ts";
import type { AssistantGiftOutcomeContext } from "./giftOutcomeContext.server.ts";
import { formatAssistantGiftOutcomeContext } from "./chatContract.ts";
import type { AssistantSavedGiftLinkContext } from "./savedGiftLinkContext.server.ts";
import { formatAssistantSavedGiftLinkContext } from "./chatContract.ts";
import { ASSISTANT_BEHAVIOR_MANIFEST } from "./assistantBehaviorManifest.ts";
import type { AssistantPetContext } from "./petContext.server.ts";
import { AI_COST_POLICY, estimateInputTokens, estimatedUsd, type AiBudget, type AiBudgetReservation, type AiTokenUsage } from "./aiBudget.ts";
import { buildAssistantResponsePlan, classifyAssistantResponseIntent } from "./responsePlan.ts";
import { createAssistantLinkPolicy, createLinkGuardStream, type AssistantLinkPolicy } from "./assistantLinkGuard.ts";
import { logAssistantLinkGuardEvent } from "../observability/safeLogger.ts";

export type AssistantProviderMessage = AssistantConversationItem | { role: "system"; content: string };
export type AssistantProviderOutput = {
  stream: AsyncIterable<string>;
  usage?: Promise<AiTokenUsage | null>;
  /** Deterministic server-owned cards, appended after the model URL guard. */
  giftProducts?: Promise<string>;
  /** Optional structured server-only proposal; never accepted from the client. */
  memoryProposal?: unknown | Promise<unknown>;
};
export type AssistantTextProvider = (
  messages: AssistantProviderMessage[],
  signal?: AbortSignal,
  reservation?: AiBudgetReservation,
) => Promise<AsyncIterable<string> | AssistantProviderOutput>;

export type AssistantProviderErrorCode =
  | "missing_api_key"
  | "authentication_failed"
  | "rate_limited"
  | "provider_unavailable"
  | "timeout"
  | "invalid_provider_response"
  | "unknown";

type SafeProviderDiagnostic = {
  errorType: AssistantProviderErrorCode;
  category:
    | "openai_key_missing"
    | "provider_auth_failed"
    | "provider_rate_limited"
    | "provider_unavailable"
    | "provider_timeout"
    | "invalid_provider_response"
    | "provider_unknown";
  status: number | null;
  requestId: string | null;
};

type ChatResponseOptions = {
  signal?: AbortSignal;
  identity?: { kind: AssistantIdentityKind; key: string };
  rateLimiter?: AssistantRateLimiter | null;
  logger?: (message: string, diagnostic?: unknown) => void;
  timeoutMs?: number;
  serverGiftOutcomes?: readonly AssistantGiftOutcomeContext[];
  serverSavedGiftLinks?: readonly AssistantSavedGiftLinkContext[];
  serverPets?: readonly AssistantPetContext[];
  serverPersonMemoryProfile?: string | null;
  serverShownGiftIdeasContext?: string | null;
  serverConversationMemory?: string | null;
  onCompleted?: (request: AssistantChatRequest, responseText: string, memoryProposal?: unknown) => Promise<void>;
  /**
   * Evidence for links in the reply (ISSUE-01). When absent, only URLs the user
   * typed in this conversation stay links; every other URL becomes a labelled
   * search link. The caller may add offer URLs to it while the reply streams.
   */
  linkPolicy?: AssistantLinkPolicy;
  prepareRequest?: (request: AssistantChatRequest) => Promise<{
    linkPolicy?: AssistantLinkPolicy;
    request: AssistantChatRequest;
    serverGiftOutcomes?: readonly AssistantGiftOutcomeContext[];
    serverSavedGiftLinks?: readonly AssistantSavedGiftLinkContext[];
    serverPets?: readonly AssistantPetContext[];
    serverPersonMemoryProfile?: string | null;
    serverShownGiftIdeasContext?: string | null;
    serverConversationMemory?: string | null;
  }>;
  budget?: AiBudget | null;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object";
}

export function classifyAssistantProviderError(error: unknown, timedOut = false): SafeProviderDiagnostic {
  if (timedOut) return { errorType: "timeout", category: "provider_timeout", status: null, requestId: null };
  const value = isRecord(error) ? error : {};
  const status = typeof value.status === "number" ? value.status : null;
  const code = typeof value.code === "string" ? value.code : "";
  const name = typeof value.name === "string" ? value.name : "";
  const constructorName = isRecord(value.constructor) && typeof value.constructor.name === "string"
    ? value.constructor.name
    : error instanceof Error ? error.constructor.name : "";
  const requestId = typeof value.request_id === "string"
    ? value.request_id
    : typeof value.requestId === "string" ? value.requestId : null;
  let errorType: AssistantProviderErrorCode = "unknown";
  if (code === "missing_api_key") errorType = "missing_api_key";
  else if (status === 401 || code === "invalid_api_key") errorType = "authentication_failed";
  else if (status === 429) errorType = "rate_limited";
  else if (status !== null && status >= 500) errorType = "provider_unavailable";
  else if (constructorName === "APIConnectionError") errorType = "provider_unavailable";
  else if (name === "AbortError") errorType = "timeout";
  else if (status === 400 || status === 422) errorType = "invalid_provider_response";
  let category: SafeProviderDiagnostic["category"] = "provider_unknown";
  if (errorType === "missing_api_key") category = "openai_key_missing";
  else if (errorType === "authentication_failed") category = "provider_auth_failed";
  else if (errorType === "rate_limited") category = "provider_rate_limited";
  else if (errorType === "provider_unavailable") category = "provider_unavailable";
  else if (errorType === "timeout") category = "provider_timeout";
  else if (errorType === "invalid_provider_response") category = "invalid_provider_response";
  return { errorType, category, status, requestId };
}

function providerFailureResponse(diagnostic: SafeProviderDiagnostic): Response {
  const status = diagnostic.errorType === "timeout" ? 504 : 503;
  return Response.json({ error: "provider_unavailable" }, { status });
}

function emptyAssistantResponse(request: AssistantChatRequest): string {
  const isGiftContext = Boolean(request.context.giftContext) || classifyAssistantResponseIntent(request.message) === "gift";
  if (!isGiftContext) {
    switch (request.locale) {
      case "uk": return "Не вдалося сформувати відповідь. Спробуй ще раз.";
      case "ru": return "Не удалось сформировать ответ. Попробуй ещё раз.";
      case "de": return "Die Antwort konnte nicht erstellt werden. Bitte versuche es noch einmal.";
      case "en": return "I couldn't form a response. Please try again.";
      case "pl":
      default: return "Nie udało się przygotować odpowiedzi. Spróbuj ponownie.";
    }
  }
  switch (request.locale) {
    case "uk":
      return "Не вдалося підібрати рекомендацію. Я не буду вигадувати вподобання. Спробуй ще раз або розкажи, що саме подобається цій людині чи може бути корисним.";
    case "ru":
      return "Не удалось подобрать рекомендацию. Я не буду выдумывать предпочтения. Попробуй ещё раз или расскажи, что именно нравится этому человеку или может пригодиться.";
    case "de":
      return "Ich konnte keine Empfehlung erstellen. Ich werde keine Vorlieben erfinden. Versuche es bitte noch einmal oder erzähle mir, was dieser Person gefällt oder nützlich sein könnte.";
    case "en":
      return "I couldn't prepare a recommendation. I won't invent preferences. Please try again or tell me what this person likes or might find useful.";
    case "pl":
    default:
      return "Nie udało się przygotować rekomendacji. Nie będę wymyślać preferencji. Spróbuj ponownie albo napisz, co ta osoba lubi lub co może jej się przydać.";
  }
}

function combinedAbortSignal(clientSignal: AbortSignal | undefined, timeoutMs: number) {
  const controller = new AbortController();
  let timedOut = false;
  const abortFromClient = () => controller.abort(clientSignal?.reason);
  if (clientSignal?.aborted) abortFromClient();
  else clientSignal?.addEventListener("abort", abortFromClient, { once: true });
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort(new DOMException("Provider request timed out", "TimeoutError"));
  }, timeoutMs);
  return {
    signal: controller.signal,
    timedOut: () => timedOut,
    cleanup: () => {
      clearTimeout(timer);
      clientSignal?.removeEventListener("abort", abortFromClient);
    },
  };
}

export async function createAssistantChatResponse(
  rawBody: unknown,
  provider: AssistantTextProvider,
  optionsOrSignal: ChatResponseOptions | AbortSignal = {},
): Promise<Response> {
  const options: ChatResponseOptions = optionsOrSignal instanceof AbortSignal
    ? { signal: optionsOrSignal }
    : optionsOrSignal;
  const logger = options.logger ?? ((message, diagnostic) => logOperationalError("assistant-chat", message, diagnostic));
  const parsed = parseAssistantChatRequest(rawBody);
  if (!parsed.success) return Response.json({ error: "invalid_request" }, { status: 400 });

  let release: (() => Promise<void>) | undefined;
  if (options.identity) {
    if (!options.rateLimiter) {
      logger("configuration missing", { missing: ["upstash_url_missing", "upstash_token_missing"] });
      return Response.json({ error: "service_unavailable" }, { status: 503 });
    }
    try {
      const result = await options.rateLimiter.check(options.identity.key, options.identity.kind);
      if (!result.allowed) {
        const retryAfter = Math.max(1, Math.min(600, Math.ceil((result.resetAt - Date.now()) / 1_000)));
        return Response.json(
          { error: "rate_limited", retryAfter },
          { status: 429, headers: { "Retry-After": String(retryAfter), "Cache-Control": "no-store" } },
        );
      }
      release = await options.rateLimiter.acquire?.(options.identity.key) ?? undefined;
      if (options.rateLimiter.acquire && !release) {
        return Response.json({ error: "too_many_concurrent_requests" }, { status: 429, headers: { "Retry-After": "5" } });
      }
    } catch {
      logger("infrastructure unavailable", { category: "upstash_unavailable" });
      return Response.json({ error: "service_unavailable" }, { status: 503 });
    }
  }

  let request: AssistantChatRequest = parsed.data;
  let serverGiftOutcomes = options.serverGiftOutcomes ?? [];
  let serverSavedGiftLinks = options.serverSavedGiftLinks ?? [];
  let serverPets = options.serverPets ?? [];
  let serverPersonMemoryProfile = options.serverPersonMemoryProfile ?? null;
  let serverShownGiftIdeasContext = options.serverShownGiftIdeasContext ?? null;
  let serverConversationMemory = options.serverConversationMemory ?? null;
  let linkPolicy = options.linkPolicy ?? null;
  if (options.prepareRequest) {
    try {
      const prepared = await options.prepareRequest(request);
      request = prepared.request;
      serverGiftOutcomes = prepared.serverGiftOutcomes ?? [];
      serverSavedGiftLinks = prepared.serverSavedGiftLinks ?? [];
      serverPets = prepared.serverPets ?? [];
      serverPersonMemoryProfile = prepared.serverPersonMemoryProfile ?? null;
      serverShownGiftIdeasContext = prepared.serverShownGiftIdeasContext ?? null;
      serverConversationMemory = prepared.serverConversationMemory ?? null;
      linkPolicy = prepared.linkPolicy ?? linkPolicy;
    } catch {
      await release?.();
      logger("verified context unavailable", { category: "verified_context_unavailable" });
      return Response.json(
        { error: "service_unavailable" },
        { status: 503, headers: { "Cache-Control": "no-store" } },
      );
    }
  }
  // When the canonical PERSON MEMORY PROFILE is present it already contains the
  // active person's memories; sending them a second time as a separate MEMORIES
  // block wastes tokens and lets the two copies drift apart.
  const activeForProfile = request.context.personResolutionStatus === "resolved" ? request.context.activePerson : null;
  const contextForPrompt = serverPersonMemoryProfile && activeForProfile
    ? {
        ...request.context,
        memories: request.context.memories.filter((group) => group.personName !== activeForProfile.name),
      }
    : request.context;
  const context = formatAssistantContext(contextForPrompt);
  const giftOutcomeContext = formatAssistantGiftOutcomeContext(serverGiftOutcomes);
  const savedGiftLinkContext = formatAssistantSavedGiftLinkContext(serverSavedGiftLinks);
  const petContext = formatAssistantPetContext(serverPets);
  const messages: AssistantProviderMessage[] = [
    { role: "system", content: buildAssistantSystemPrompt(request.locale) },
    { role: "system", content: "Interpret the latest message using the whole conversation. Distinguish emotional sharing, agreement to your previous offer, a choice among prior options, refusal, and a topic change by meaning, not trigger words. For emotional sharing, respond warmly without redirecting to gifts or tasks. For acceptance of a concrete offer, carry it out now using the appropriate tool; preserve the active person, stated budget and previously discussed options. Do not ask for the same agreement again or restart a generic list. Never claim an action or search happened unless the tool actually ran." },
    { role: "system", content: buildAssistantResponsePlan(request) },
    ...(context ? [{ role: "system" as const, content: context }] : []),
    ...(giftOutcomeContext ? [{ role: "system" as const, content: giftOutcomeContext }] : []),
    ...(savedGiftLinkContext ? [{ role: "system" as const, content: savedGiftLinkContext }] : []),
    ...(petContext ? [{ role: "system" as const, content: petContext }] : []),
    ...(serverPersonMemoryProfile ? [{ role: "system" as const, content: serverPersonMemoryProfile }] : []),
    ...(serverShownGiftIdeasContext ? [{ role: "system" as const, content: serverShownGiftIdeasContext }] : []),
    ...(serverConversationMemory ? [{ role: "system" as const, content: serverConversationMemory }] : []),
    ...request.conversation,
    { role: "user", content: request.message },
  ];
  let budgetReservation: AiBudgetReservation | undefined;
  if (options.budget === null) {
    await release?.();
    logger("configuration missing", { category: "ai_budget_missing" });
    return Response.json({ error: "service_unavailable" }, { status: 503, headers: { "Cache-Control": "no-store" } });
  }
  if (options.budget) {
    try {
      const budget = await options.budget.reserve(
        estimateInputTokens(messages),
        ASSISTANT_CHAT_CONFIG.maxOutputTokens,
      );
      if (!budget.allowed) {
        await release?.();
        return Response.json(
          { error: "daily_ai_budget_exceeded", retryAfter: budget.retryAfterSeconds },
          { status: 429, headers: { "Retry-After": String(budget.retryAfterSeconds), "Cache-Control": "no-store" } },
        );
      }
      budgetReservation = budget.reservation;
    } catch {
      await release?.();
      logger("infrastructure unavailable", { category: "ai_budget_unavailable" });
      return Response.json({ error: "service_unavailable" }, { status: 503, headers: { "Cache-Control": "no-store" } });
    }
  }
  const abort = combinedAbortSignal(options.signal, options.timeoutMs ?? ASSISTANT_CHAT_CONFIG.requestTimeoutMs);

  try {
    const providerOutput = await provider(messages, abort.signal, budgetReservation);
    const output = Symbol.asyncIterator in providerOutput ? providerOutput : providerOutput.stream;
    const usage = Symbol.asyncIterator in providerOutput ? undefined : providerOutput.usage;
    const giftProducts = Symbol.asyncIterator in providerOutput ? undefined : providerOutput.giftProducts;
    const memoryProposal = Symbol.asyncIterator in providerOutput ? undefined : providerOutput.memoryProposal;
    const encoder = new TextEncoder();
    const policy = linkPolicy ?? createAssistantLinkPolicy({
      locale: request.locale,
      userMessages: [request.message, ...request.conversation.filter((item) => item.role === "user").map((item) => item.content)],
    });
    const linkGuard = createLinkGuardStream(policy);
    const stream = new ReadableStream<Uint8Array>({
      async start(controller) {
        let completedText = "";
        // The browser and happy_chat_turns receive the same guarded text.
        const emit = (text: string) => {
          if (!text) return;
          if (completedText.length < 8000) completedText += text.slice(0, 8000 - completedText.length);
          controller.enqueue(encoder.encode(text));
        };
        try {
          for await (const chunk of output) {
            if (abort.signal.aborted) break;
            if (typeof chunk !== "string") throw Object.assign(new Error("invalid provider response"), { status: 422 });
            if (chunk) emit(linkGuard.push(chunk));
          }
          emit(linkGuard.flush());
          if (giftProducts) emit(await giftProducts);
          if (linkGuard.kept || linkGuard.replaced) logAssistantLinkGuardEvent({ kept: linkGuard.kept, replaced: linkGuard.replaced });
          const actualUsage = await usage;
          if (actualUsage) {
            await budgetReservation?.settle(actualUsage).catch(() => {
              logOperationalWarning("ai-budget", "settlement-skipped", { category: "upstash_unavailable" });
            });
            logAiUsageEvent({
              feature: "assistant",
              ...actualUsage,
              estimatedUsd: estimatedUsd(actualUsage),
              behaviorVersion: ASSISTANT_BEHAVIOR_MANIFEST.behaviorVersion,
              pricingVersion: AI_COST_POLICY.version,
            });
          }
          const structuredProposal = memoryProposal === undefined ? undefined : await Promise.resolve(memoryProposal).catch(() => undefined);
          const responseText = completedText.trim() ? completedText : emptyAssistantResponse(request);
          if (completedText.trim() === "") controller.enqueue(encoder.encode(responseText));
          if (completedText.trim() || structuredProposal !== undefined) await options.onCompleted?.(request, responseText, structuredProposal).catch(() => {
            logOperationalWarning("assistant-chat", "conversation-history-save-skipped");
          });
          controller.close();
        } catch (error) {
          // Text already received is still delivered (guarded) before the error surfaces.
          try { emit(linkGuard.flush()); } catch { /* stream already closed */ }
          if (options.signal?.aborted) controller.close();
          else {
            logger("provider stream failed", classifyAssistantProviderError(error, abort.timedOut()));
            controller.error(new Error("provider stream failed"));
          }
        } finally {
          abort.cleanup();
          await release?.();
        }
      },
    });
    return new Response(stream, {
      headers: {
        "Content-Type": "text/plain; charset=utf-8",
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
        "X-HappyDate-Assistant-Version": ASSISTANT_BEHAVIOR_MANIFEST.behaviorVersion,
      },
    });
  } catch (error) {
    abort.cleanup();
    await release?.();
    if (options.signal?.aborted) return new Response(null, { status: 499 });
    const guarded = aiExecutionFailureResponse(error);
    if (guarded) return guarded;
    const diagnostic = classifyAssistantProviderError(error, abort.timedOut());
    logger("provider request failed", diagnostic);
    return providerFailureResponse(diagnostic);
  }
}
