import { logHostedAiAttestation, readHostedSessionConfig } from "@/lib/assistant/hostedTestSession.server";
import OpenAI from "openai";
import { giftProductCards } from "@/lib/assistant/giftProductCards";
import { ASSISTANT_CHAT_CONFIG } from "@/lib/assistant/chatConfig";
import { getAssistantEnvironmentStatus, getMissingAssistantConfiguration, isAssistantPersistenceConfigured } from "@/lib/assistant/chatEnvironment";
import { parseAssistantChatRequest } from "@/lib/assistant/chatContract";
import { createAssistantRlsClient, getAssistantRequestIdentity } from "@/lib/assistant/chatIdentity";
import { createConfiguredAssistantRateLimiter } from "@/lib/assistant/rateLimiter";
import { createAssistantChatResponse, type AssistantProviderMessage } from "@/lib/assistant/chatServer";
import { loadAssistantGiftOutcomeContext } from "@/lib/assistant/giftOutcomeContext.server";
import { loadAssistantSavedGiftLinkContext } from "@/lib/assistant/savedGiftLinkContext.server";
import { loadAssistantPetContext } from "@/lib/assistant/petContext.server";
import { readBoundedJson } from "@/lib/server/readBoundedJson";
import { logOperationalError, logOperationalWarning } from "@/lib/observability/safeLogger";
import { getHomeRepositoryData } from "@/lib/repositories/home/home.repository";
import { buildGuestAssistantRequest, buildVerifiedAssistantRequest } from "@/lib/assistant/verifiedAssistantContext.server";
import { type AiTokenUsage } from "@/lib/assistant/aiBudget";
import { withAiExecutionScope, runMeteredAiStream, parseOpenAiUsage } from "@/lib/assistant/aiExecution.server";
import type { ChatCompletionCreateParamsStreaming } from "openai/resources/chat/completions";
import { loadAssistantPersonSymbol } from "@/lib/assistant/personSymbolContext.server";
import { loadPersonHappyConversationHistory, savePersonHappyConversation } from "@/lib/assistant/happyConversationHistory.server";
import { listShownGiftIdeas } from "@/lib/gift-intelligence/shownGiftIdeas.server";
import { formatShownIdeasContext } from "@/lib/gift-intelligence/shownGiftIdeas";
import { loadConversationMemoryContext, loadMergedPersonHistory, saveChatTurn, summarizeConversationsIfDue } from "@/lib/assistant/conversationMemory.server";
import { queueKnowledgeCandidate } from "@/lib/happy/learning/knowledgeQueue.server";
import { memoryProposalCandidateSchema } from "@/lib/happy/actions/memoryProposal.server";
import { after } from "next/server";
import { SUGGEST_GIFTS_TOOL, SUGGEST_GIFTS_TOOL_NAME, parseSuggestGiftsArgs, runSuggestGiftsTool } from "@/lib/assistant/giftTool.server";
import { DEFAULT_LOCALE, normalizeLocale } from "@/i18n/config";
import { buildUnifiedPersonContext } from "@/lib/person-context";
import { ChatScopeNotFoundError, resolveVerifiedChatScope } from "@/lib/assistant/chatScope";
import { getActiveTaskDecisions } from "@/lib/happy/taskDecisions.server";
import { createAssistantLinkPolicy, type AssistantLinkPolicy } from "@/lib/assistant/assistantLinkGuard";
import { offerUrlsFromGiftToolResult, withDefaultBudget, withoutUnstatedBudget } from "@/lib/assistant/giftToolResult";
import { applicableGiftBudget, detectGiftOccasion, extractBudgetStatement, formatGiftBudgetContext, isStatedBudgetAmount, occasionFromCategory, type GiftBudgetEntry, type GiftOccasionKey } from "@/lib/assistant/giftBudgetMemory";
import { loadPersonGiftBudgetMemory } from "@/lib/assistant/giftBudgetMemory.server";
import { withServerPersonResolution, type ServerPersonAttribution } from "@/lib/assistant/serverPersonResolution";
import { isGiftBudgetStoreEnabled, recordGiftBudget } from "@/lib/assistant/giftBudgetStore.server";
import { MEMORY_GENERATION_HEADER, parseClientMemoryGeneration, readMemoryGeneration, shouldDropClientConversation, type MemoryGeneration } from "@/lib/assistant/memoryGeneration";

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const runtime = "nodejs";
// Explicit so the limit is validated by the Vercel build, not inferred from plan defaults.
// Longest chain (chat round + gifts + search + chat round) stays well under it; every single
// provider call is aborted at <= 60 s, which is below the 75 s concurrency lease.
export const maxDuration = 300;

export async function POST(request: Request) {
  const parsedBody = await readBoundedJson(request, 64 * 1024);
  if (!parsedBody.ok) {
    return Response.json(
      { error: parsedBody.error },
      { status: parsedBody.status, headers: { "Cache-Control": "no-store" } },
    );
  }
  const body = parsedBody.value;
  const clientMemoryGeneration = parseClientMemoryGeneration((body as { memoryGeneration?: unknown } | null)?.memoryGeneration);

  const parsed = parseAssistantChatRequest(body);
  if (!parsed.success) {
    logHostedAiAttestation(body);
    return Response.json({ error: "invalid_request" }, { status: 400 });
  }

  const environmentStatus = getAssistantEnvironmentStatus();
  if (process.env.NODE_ENV === "production" && !environmentStatus.productionReady) {
    // Names of the missing settings only (never values) so the cause is visible in logs, and a distinct
    // error code so the UI does not present a missing environment as a transient failure. The guard stays closed.
    logOperationalError("assistant-chat", "configuration-missing", {
      category: getMissingAssistantConfiguration().join("."),
    });
    return Response.json(
      { error: "ai_not_configured" },
      { status: 503, headers: { "Cache-Control": "no-store" } },
    );
  }

  const identity = await getAssistantRequestIdentity(request);
  if (parsed.data.scope.type !== "global" && (identity.kind !== "authenticated" || !identity.userId)) {
    return Response.json({ error: "unauthorized" }, { status: 401, headers: { "Cache-Control": "no-store" } });
  }
  // HD-PREVIEW-001: a signed-in user's chat needs server memory (context + saving).
  // If this deployment cannot provide it, say so before any paid call instead of
  // answering as a guest and silently storing nothing.
  if (identity.kind === "authenticated" && identity.userId && !isAssistantPersistenceConfigured()) {
    logOperationalError("assistant-chat", "configuration-missing", { category: "persistence_missing" });
    return Response.json(
      { error: "memory_unavailable" },
      { status: 503, headers: { "Cache-Control": "no-store" } },
    );
  }
  let verifiedScope: Awaited<ReturnType<typeof resolveVerifiedChatScope>> | null = null;
  const isGiftFlowRequest = Boolean(parsed.data.context.giftRequest);
  let verifiedContextReady = false;
  // Server-verified recipient for the gift tool; set only after context is verified.
  let toolPersonId: string | null = null;
  let toolLocale: string = parsed.data.locale;
  // Evidence for links in this reply (ISSUE-01): user-typed URLs, the user's saved
  // gift links and, once the gift pipeline ran, its exact offer URLs. Nothing else.
  let linkPolicy: AssistantLinkPolicy | null = null;
  // The one budget the user stated for this person and occasion, used when the model omits it.
  let toolDefaultBudget: { amount: number; currency: string } | null = null;
  // What the user actually said in this request and budget memory: the only sources a budget may come from.
  let toolUserTexts: string[] = [];
  let toolBudgetEntries: GiftBudgetEntry[] = [];
  // HD-MEM-002: how the server tied this exchange to a person, and the budget scope of the request.
  let turnAttribution: ServerPersonAttribution | null = null;
  // HD-PRIV-001: memory generation read when the request started; every conversation-derived
  // write carries it and the database rejects it if the user erased their conversations meanwhile.
  let memoryGeneration: MemoryGeneration = null;
  let budgetScope: { eventId: string | null; occurrenceDate: string | null; occasion: GiftOccasionKey | null } = { eventId: null, occurrenceDate: null, occasion: null };
  if (identity.kind === "authenticated" && identity.userId) {
    try {
      const rlsSession = createAssistantRlsClient(request);
      if (!rlsSession) return Response.json({ error: "unauthorized" }, { status: 401, headers: { "Cache-Control": "no-store" } });
      verifiedScope = await resolveVerifiedChatScope({ client: rlsSession.client, userId: identity.userId, scope: parsed.data.scope });
    } catch (error) {
      if (error instanceof ChatScopeNotFoundError) return Response.json({ error: "not_found" }, { status: 404, headers: { "Cache-Control": "no-store" } });
      logOperationalWarning("assistant-chat", "scope-resolution-failed", { category: error instanceof Error ? error.name : "unknown" });
      return Response.json({ error: "service_unavailable" }, { status: 503, headers: { "Cache-Control": "no-store" } });
    }
  }
  // Chat has a route-level limiter before the shared provider boundary.
  try {
    readHostedSessionConfig();
  } catch {
    return Response.json({ error: "service_unavailable" }, { status: 503, headers: { "Cache-Control": "no-store" } });
  }
  const rateLimiter = createConfiguredAssistantRateLimiter();
  const apiKey = process.env.OPENAI_API_KEY?.trim();

  const chatResponse = await createAssistantChatResponse(
    body,
    async (messages: AssistantProviderMessage[], signal?: AbortSignal) => {
      if (!apiKey) throw Object.assign(new Error("OpenAI is not configured"), { code: "missing_api_key" });
      const proposalToolEnabled = verifiedContextReady && verifiedScope?.type !== "global" && Boolean(verifiedScope?.personId);
      const giftToolEnabled = verifiedContextReady && Boolean(toolPersonId) && identity.kind === "authenticated" && Boolean(identity.userId);
      const tools = [
        ...(proposalToolEnabled ? [{
          type: "function" as const,
          function: {
            name: "propose_memory",
            description: "Propose one stable person fact explicitly stated by the user for approval. Never use this for task-local decisions, uncertainty, assistant text, or inferred facts.",
            strict: true,
            parameters: {
              type: "object",
              properties: {
                kind: { type: "string", enum: ["general_person_knowledge", "task_local", "uncertain", "do_not_remember"] },
                content: { type: "string", minLength: 1, maxLength: 2_000 },
              },
              required: ["kind", "content"],
              additionalProperties: false,
            },
          },
        }] : []),
        ...(giftToolEnabled ? [SUGGEST_GIFTS_TOOL] : []),
      ];
      const params: ChatCompletionCreateParamsStreaming = {
          store: false,
          model: ASSISTANT_CHAT_CONFIG.model,
          temperature: ASSISTANT_CHAT_CONFIG.temperature,
          max_completion_tokens: ASSISTANT_CHAT_CONFIG.maxOutputTokens,
          stream: true,
          stream_options: { include_usage: true },
          messages,
          ...(tools.length ? { tools, tool_choice: "auto" as const } : {}),
      };
      // Every model round is its own metered call (SEC-01): rate limit,
      // concurrency lease, daily budget and hosted-session accounting.
      const meteredRound = (roundParams: ChatCompletionCreateParamsStreaming) => withAiExecutionScope(identity, () => runMeteredAiStream({
        feature: "chat", model: roundParams.model, payload: roundParams, maxOutputTokens: ASSISTANT_CHAT_CONFIG.maxOutputTokens,
        call: () => new OpenAI({ apiKey, maxRetries: 0 }).chat.completions.create(roundParams, { signal }),
        usage: chunk => parseOpenAiUsage(chunk.usage, "chat"),
      }));
      const stream = await meteredRound(params);

      let resolveProducts: (cards: string) => void = () => undefined;
      const giftProducts = new Promise<string>((resolve) => { resolveProducts = resolve; });
      let resolveUsage: (usage: AiTokenUsage | null) => void = () => undefined;
      let resolveMemoryProposal: (proposal: unknown) => void = () => undefined;
      const usage = new Promise<AiTokenUsage | null>((resolve) => { resolveUsage = resolve; });
      const memoryProposal = new Promise<unknown>((resolve) => { resolveMemoryProposal = resolve; });
      return {
        usage,
        giftProducts,
        memoryProposal: proposalToolEnabled ? memoryProposal : undefined,
        stream: (async function* () {
          let measured: AiTokenUsage | null = null;
          let productCards = "";
          let initialText = "";
          const addUsage = (next: AiTokenUsage) => {
            measured = {
              inputTokens: (measured?.inputTokens ?? 0) + next.inputTokens,
              outputTokens: (measured?.outputTokens ?? 0) + next.outputTokens,
            };
          };
          const toolArguments = new Map<number, { id: string; name: string; arguments: string }>();
          try {
            let roundUsage: AiTokenUsage | null = null;
            for await (const chunk of stream) {
              if (chunk.usage) {
                roundUsage = {
                  inputTokens: chunk.usage.prompt_tokens,
                  outputTokens: chunk.usage.completion_tokens,
                };
              }
              const content = chunk.choices[0]?.delta?.content;
              if (content) initialText += content;
              for (const toolCall of chunk.choices[0]?.delta?.tool_calls ?? []) {
                const current = toolArguments.get(toolCall.index) ?? { id: "", name: "", arguments: "" };
                current.id += toolCall.id ?? "";
                current.name += toolCall.function?.name ?? "";
                current.arguments += toolCall.function?.arguments ?? "";
                toolArguments.set(toolCall.index, current);
              }
            }
            if (roundUsage) addUsage(roundUsage);

            // Second round: the model asked for gift ideas. The shared Gift
            // Intelligence pipeline runs for the server-verified person (its own
            // provider calls are metered separately), then the model presents
            // the result in its own words through one more metered round.
            const calls = [...toolArguments.values()];
            const giftCall = giftToolEnabled ? calls.find((call) => call.name === SUGGEST_GIFTS_TOOL_NAME) : undefined;
            if (giftCall && toolPersonId && identity.userId) {
              const giftResult = await runSuggestGiftsTool({
                userId: identity.userId,
                personId: toolPersonId,
                locale: normalizeLocale(toolLocale) ?? DEFAULT_LOCALE,
                args: withDefaultBudget(
                  withoutUnstatedBudget(parseSuggestGiftsArgs(giftCall.arguments), (amount) => isStatedBudgetAmount(amount, { userTexts: toolUserTexts, entries: toolBudgetEntries })),
                  toolDefaultBudget,
                ),
                eventId: verifiedScope?.type === "event" || verifiedScope?.type === "task" ? verifiedScope.eventId : null,
                signal,
                memoryGeneration,
              });
              linkPolicy?.allow(offerUrlsFromGiftToolResult(giftResult));
              productCards = giftProductCards(giftResult);
              const followUpParams: ChatCompletionCreateParamsStreaming = {
                store: false,
                model: ASSISTANT_CHAT_CONFIG.model,
                temperature: ASSISTANT_CHAT_CONFIG.temperature,
                max_completion_tokens: ASSISTANT_CHAT_CONFIG.maxOutputTokens,
                stream: true,
                stream_options: { include_usage: true },
                messages: [
                  ...messages,
                  ...(productCards ? [{ role: "system" as const, content: "The app will append verified product cards grouped by gift idea immediately after your reply. Write only a short introduction in the response language and a reminder to check final price and stock; do not repeat the product list, pictures, or URLs." }] : []),
                  {
                    role: "assistant",
                    content: null,
                    tool_calls: calls.map((call) => ({
                      id: call.id,
                      type: "function" as const,
                      function: { name: call.name, arguments: call.arguments || "{}" },
                    })),
                  },
                  ...calls.map((call) => ({
                    role: "tool" as const,
                    tool_call_id: call.id,
                    content: call === giftCall ? giftResult : JSON.stringify({ status: "received" }),
                  })),
                ],
              };
              const followUp = await meteredRound(followUpParams);
              let followUpUsage: AiTokenUsage | null = null;
              let introduction = "";
              for await (const chunk of followUp) {
                if (chunk.usage) {
                  followUpUsage = { inputTokens: chunk.usage.prompt_tokens, outputTokens: chunk.usage.completion_tokens };
                }
                const content = chunk.choices[0]?.delta?.content;
                if (content) { if (productCards) introduction += content; else yield content; }
              }
              if (productCards) yield introduction.slice(0, 1000);
              if (followUpUsage) addUsage(followUpUsage);
            } else if (initialText) yield initialText;
          } finally {
            resolveProducts(productCards);
            resolveUsage(measured);
            let proposal: unknown;
            const first = [...toolArguments.values()].find((call) => call.name === "propose_memory");
            if (first) {
              try { proposal = JSON.parse(first.arguments); } catch { proposal = undefined; }
            }
            resolveMemoryProposal(proposal);
          }
        })(),
      };
    },
    {
      signal: request.signal,
      identity,
      rateLimiter,
      onCompleted: async (preparedRequest, responseText, memoryProposal) => {
        if (identity.kind !== "authenticated" || !identity.userId) return;
        const userId = identity.userId;
        const active = preparedRequest.context.personResolutionStatus === "resolved" ? preparedRequest.context.activePerson : null;
        // Person this exchange is about: a verified scope wins, otherwise the
        // server-resolved active person. Never a model or browser value.
        const scopedPersonId = verifiedScope && verifiedScope.type !== "global" ? verifiedScope.personId : null;
        const turnPersonId = scopedPersonId ?? active?.id ?? null;
        if (verifiedContextReady && verifiedScope && memoryProposal !== undefined && turnPersonId) {
          // Structured proposals are supplied by a trusted provider/tool
          // boundary only; the browser request and assistant text are never
          // interpreted as commands here. They enter the single knowledge queue.
          const candidate = memoryProposalCandidateSchema.safeParse(memoryProposal);
          if (candidate.success) {
            await queueKnowledgeCandidate({
              userId,
              personId: turnPersonId,
              taskId: verifiedScope.type === "task" ? verifiedScope.taskId : null,
              kind: candidate.data.kind,
              content: candidate.data.content,
              sourceText: preparedRequest.message,
              source: "chat_tool",
              memoryGeneration,
            }).catch(() => undefined);
          }
        }
        if (verifiedContextReady && responseText.trim()) {
          const savedTurn = await saveChatTurn({
            userId,
            personId: turnPersonId,
            // A gift-flow chat (opened for one person's event) is stored as an event chat, so the
            // restored global history can include global chats attributed to a person without
            // mixing in gift-flow conversations (HD-CHAT-002 segment rules).
            scope: verifiedScope && verifiedScope.type !== "global" ? verifiedScope.type : isGiftFlowRequest ? "event" : "global",
            userMessage: preparedRequest.message,
            happyResponse: responseText,
            memoryGeneration,
          }).catch(() => null);
          // HD-MEM-002: a budget (or "forget the budget") the USER stated is stored for the
          // server-attributed person, tied to its source turn (deleted with it). Never model text.
          if (savedTurn && turnPersonId && turnAttribution && isGiftBudgetStoreEnabled()) {
            const statement = extractBudgetStatement(preparedRequest.message);
            const rls = statement ? createAssistantRlsClient(request) : null;
            if (statement && rls) {
              const statedOccasion = statement === "clear" ? detectGiftOccasion(preparedRequest.message) : statement.occasion;
              // The request's event scope applies only when the message names no other occasion.
              const inScope = statement !== "clear" && (!statedOccasion || statedOccasion === budgetScope.occasion);
              await recordGiftBudget({
                client: rls.client,
                personId: turnPersonId,
                statement: statement === "clear" ? null : statement,
                occasion: statedOccasion ?? (inScope ? budgetScope.occasion : null),
                eventId: inScope ? budgetScope.eventId : null,
                occurrenceDate: inScope ? budgetScope.occurrenceDate : null,
                statedAt: savedTurn.createdAt,
                attribution: turnAttribution,
                source: "chat_message",
                sourceTurnId: savedTurn.id,
              });
            }
          }
          // Rolling summaries run after the reply so they never delay the user.
          // They are metered under their own feature inside the SEC-01 boundary.
          try { after(() => summarizeConversationsIfDue({ userId })); }
          catch { void summarizeConversationsIfDue({ userId }); }
        }
        if (!active) return;
        if (responseText.trim()) {
          await savePersonHappyConversation({ userId, personId: active.id, userMessage: preparedRequest.message, happyResponse: responseText, memoryGeneration });
        }
      },
      prepareRequest: async (clientRequest) => {
        if (identity.kind !== "authenticated" || !identity.userId) {
          return { request: buildGuestAssistantRequest(clientRequest) };
        }
        try {
          const rlsSession = createAssistantRlsClient(request);
          if (!rlsSession) throw new Error("RLS client unavailable");
          memoryGeneration = await readMemoryGeneration(rlsSession.client, identity.userId);
          // After an erasure, the browser's in-memory conversation may still hold erased
          // messages (other tab, other device, stale cache): it is not used as context.
          if (shouldDropClientConversation(memoryGeneration, clientMemoryGeneration)) {
            clientRequest = { ...clientRequest, conversation: [] };
          }
          const homeData = await getHomeRepositoryData(
            rlsSession.client,
            identity.userId,
            rlsSession.accessToken,
            { includeGiftHistory: true },
          );
          // HD-PREVIEW-001: the user's people, events and knowledge are the context.
          // The repository reports a failed section instead of throwing; without
          // them the reply would be a context-less one that looks normal.
          if (homeData.errors.some((failure) => failure.section === "people" || failure.section === "events" || failure.section === "memories")) {
            throw new Error("verified context incomplete");
          }
          const taskDecisions = verifiedScope?.type === "task"
            ? await getActiveTaskDecisions(rlsSession.client, { userId: identity.userId, taskId: verifiedScope.taskId })
            : null;
          if (verifiedScope?.type === "task" && !taskDecisions) throw new Error("task decisions unavailable");
          const resolution = withServerPersonResolution(
            buildVerifiedAssistantRequest(clientRequest, homeData, verifiedScope ?? { type: "global", userId: "guest" }, taskDecisions),
            verifiedScope?.type ?? "global",
          );
          const verifiedRequest = resolution.request;
          turnAttribution = resolution.attribution;
          verifiedContextReady = true;
          toolPersonId = verifiedRequest.context.personResolutionStatus === "resolved" ? verifiedRequest.context.activePerson?.id ?? null : null;
          toolLocale = verifiedRequest.locale;
          const [serverGiftOutcomes, serverSavedGiftLinks, serverPets, serverSymbol, serverHappyConversations, serverShownGiftIdeas] = verifiedRequest.context.activePerson
            && verifiedRequest.context.personResolutionStatus === "resolved"
              ? await Promise.all([
                  loadAssistantGiftOutcomeContext({ userId: identity.userId, personId: verifiedRequest.context.activePerson.id }),
                  loadAssistantSavedGiftLinkContext({ userId: identity.userId, personId: verifiedRequest.context.activePerson.id }),
                  loadAssistantPetContext({ userId: identity.userId, personId: verifiedRequest.context.activePerson.id }),
                  loadAssistantPersonSymbol({ userId: identity.userId, personId: verifiedRequest.context.activePerson.id }),
                  loadPersonHappyConversationHistory({ userId: identity.userId, personId: verifiedRequest.context.activePerson.id }),
                  listShownGiftIdeas({ userId: identity.userId, personId: verifiedRequest.context.activePerson.id }),
                ])
              : [[], [], [], null, [], []];
          const active = verifiedRequest.context.activePerson;
          // One exchange enters the prompt once: merge both history stores and drop what the live window already carries.
          const mergedPersonHistory = active && verifiedRequest.context.personResolutionStatus === "resolved"
            ? await loadMergedPersonHistory({ userId: identity.userId, personId: active.id, legacy: serverHappyConversations, conversation: verifiedRequest.conversation })
            : [];
          linkPolicy = createAssistantLinkPolicy({
            locale: verifiedRequest.locale,
            userMessages: [verifiedRequest.message, ...verifiedRequest.conversation.filter((item) => item.role === "user").map((item) => item.content)],
            savedUrls: serverSavedGiftLinks.map((link) => link.url),
            privateNames: homeData.people.map((person) => person.name),
          });
          const homePerson = active ? homeData.people.find((person) => person.id === active.id) : null;
          const serverPersonMemoryProfile = active && homePerson ? buildUnifiedPersonContext({
            personId: active.id,
            personName: active.name,
            relationLabel: active.relation,
            birthday: active.birthday,
            knowledge: homeData.knowledge,
            symbol: serverSymbol,
            pets: serverPets,
            happyConversations: mergedPersonHistory,
            locale: verifiedRequest.locale === "uk" ? "uk" : "en",
          }).forChat : null;
          const memoryScope = verifiedScope?.type ?? "global";
          const memoryPersonId = verifiedScope && verifiedScope.type !== "global" ? verifiedScope.personId : (active?.id ?? null);
          const serverConversationMemory = await loadConversationMemoryContext({
            userId: identity.userId,
            scope: memoryScope,
            personId: memoryPersonId,
            conversation: verifiedRequest.conversation,
            includeRecentTurns: !active,
            includeUnattributedTurns: Boolean(active),
            activePersonName: active?.name ?? null,
          });
          // Budgets the user stated for THIS person (owner RLS + user_id + person_id), newest per scope.
          const giftContext = verifiedRequest.context.giftContext ?? null;
          const scopedEventId = verifiedScope?.type === "event" || verifiedScope?.type === "task" ? verifiedScope.eventId : null;
          const currentOccasion = detectGiftOccasion(verifiedRequest.message)
            ?? occasionFromCategory(giftContext?.eventType === "birthday" ? "birthday" : null)
            ?? occasionFromCategory(scopedEventId ? homeData.events.find((event) => event.id === scopedEventId)?.category : null)
            ?? occasionFromCategory(giftContext ? homeData.events.find((event) => event.id === giftContext.eventId)?.category : null);
          // Event scope: a real owned event id (explicit scope or verified gift flow); a synthetic
          // birthday occurrence ("birthday-<person>:<date>") is kept as occasion + occurrence date.
          const giftEventId = giftContext && UUID_PATTERN.test(giftContext.eventId) ? giftContext.eventId : null;
          budgetScope = {
            eventId: scopedEventId && UUID_PATTERN.test(scopedEventId) ? scopedEventId : giftEventId,
            occurrenceDate: giftContext?.eventDate && /^\d{4}-\d{2}-\d{2}$/.test(giftContext.eventDate) ? giftContext.eventDate : null,
            occasion: currentOccasion,
          };
          const budgetMemory = active && verifiedRequest.context.personResolutionStatus === "resolved"
            ? await loadPersonGiftBudgetMemory({ client: rlsSession.client, userId: identity.userId, personId: active.id, currentOccasion, currentEventId: budgetScope.eventId, currentOccurrenceDate: budgetScope.occurrenceDate })
            : { entries: [] as GiftBudgetEntry[], clearedAt: null };
          const budgetEntries = budgetMemory.entries;
          toolDefaultBudget = applicableGiftBudget(budgetEntries);
          toolBudgetEntries = budgetEntries;
          toolUserTexts = [verifiedRequest.message, ...verifiedRequest.conversation.filter((item) => item.role === "user").map((item) => item.content)];
          const serverGiftBudgetContext = active ? formatGiftBudgetContext({ personName: active.name, entries: budgetEntries, currentOccasion, clearedAt: budgetMemory.clearedAt }) : null;
          return {
            request: verifiedRequest,
            serverGiftOutcomes,
            serverSavedGiftLinks,
            serverPets,
            serverPersonMemoryProfile,
            serverShownGiftIdeasContext: formatShownIdeasContext(serverShownGiftIdeas),
            serverConversationMemory: [serverConversationMemory, serverGiftBudgetContext].filter(Boolean).join("\n\n") || null,
            linkPolicy,
          };
        } catch (error) {
          verifiedContextReady = false;
          toolPersonId = null;
          linkPolicy = null;
          toolDefaultBudget = null;
          toolBudgetEntries = [];
          toolUserTexts = [];
          turnAttribution = null;
          // HD-PREVIEW-001: a signed-in user never gets a context-less reply that
          // would not be saved yet looks like a normal one. Rethrowing makes the
          // chat server answer 503 before the budget reservation and the paid call;
          // the user sees a retryable error instead of a reply without memory.
          logOperationalWarning("assistant-chat", "verified-context-unavailable", {
            reason: error instanceof Error ? error.name : "unknown",
          });
          throw error;
        }
      },
    },
  );
  // HD-PRIV-001: the browser keeps the generation its conversation was built in and
  // sends it back, so a cache from before an erasure is not used as context.
  if (memoryGeneration !== null) {
    try { chatResponse.headers.set(MEMORY_GENERATION_HEADER, String(memoryGeneration)); }
    catch { /* immutable headers: the client then sends no generation and its cache is dropped */ }
  }
  return chatResponse;
}
