import "server-only";
import { attachProductOffers } from "@/lib/gift-intelligence/giftProductSearch.server";
import type { GiftRecommendationSuggestion } from "@/lib/gift-intelligence/giftIntelligence.types";
import {
  findOwnedGiftPerson,
  loadGiftIntelligenceSource,
  saveGiftIdeas,
} from "@/lib/repositories/giftIntelligenceRepository.server";
import { normalizeGiftDiscoveryRequest } from "@/lib/gift-discovery";
import {
  boundedString,
  GIFT_AI_TIMEOUT_MS,
  runGiftRecommendationPipeline,
} from "@/lib/gift-intelligence/giftRecommendationService.server";
import type { AppLocale } from "@/i18n/config";
import { AiExecutionError } from "./aiExecutionError";
import { logOperationalWarning } from "@/lib/observability/safeLogger";

export const SUGGEST_GIFTS_TOOL_NAME = "suggest_gifts";

/**
 * Chat-side entry to the one Gift Intelligence pipeline. The model may only
 * choose the occasion and an optional budget; the recipient is always the
 * server-verified active person and never an argument.
 */
export const SUGGEST_GIFTS_TOOL = {
  type: "function" as const,
  function: {
    name: SUGGEST_GIFTS_TOOL_NAME,
    description:
      "Generate fresh, personalised gift ideas for the ACTIVE PERSON using the same engine as the gift page (confirmed memories, pets, notes, past gift feedback, previous gifts). Call it whenever the user wants concrete gift options or accepts a prior offer to find products/links, however they phrase it. Resolve their intent from the entire conversation, not particular words. Set idea_source=previous_list to find products for the already discussed list; do not generate replacements. Use previous_idea_numbers to select mentioned numbered options, or [] for all. For a prior offer in prose, put the exact product phrase from that offer in previous_idea_titles; never invent a reference. Set idea_source=fresh only for a new selection. Budget and occasion are optional. The app displays the returned products inline. Do not generate a separate generic list or offer to find links later.",
    strict: true,
    parameters: {
      type: "object",
      properties: {
        idea_source: { type: "string", enum: ["previous_list", "fresh"] },
        previous_idea_titles: { type: "array", items: { type: "string", maxLength: 200 }, maxItems: 5 },
        previous_idea_numbers: { type: "array", items: { type: "integer", minimum: 1, maximum: 5 }, maxItems: 5 },
        occasion: { type: ["string", "null"], maxLength: 80 },
        budget_amount: { type: ["number", "null"] },
        budget_currency: { type: ["string", "null"], maxLength: 12 },
      },
      required: ["idea_source", "previous_idea_numbers", "previous_idea_titles", "occasion", "budget_amount", "budget_currency"],
      additionalProperties: false,
    },
  },
};

export type SuggestGiftsArgs = { idea_source?: unknown; previous_idea_numbers?: unknown; previous_idea_titles?: unknown; occasion?: unknown; budget_amount?: unknown; budget_currency?: unknown };

export function parseSuggestGiftsArgs(raw: string): SuggestGiftsArgs {
  try {
    const value = JSON.parse(raw) as unknown;
    return value && typeof value === "object" && !Array.isArray(value) ? value as SuggestGiftsArgs : {};
  } catch {
    return {};
  }
}

/** Returns the JSON string handed back to the model as the tool result. */
export async function runSuggestGiftsTool(input: {
  userId: string;
  personId: string;
  locale: AppLocale;
  args: SuggestGiftsArgs;
  eventId?: string | null;
  signal?: AbortSignal;
  /** HD-PRIV-001: generation observed when the chat request started. */
  memoryGeneration?: number | null;
  /** Server-extracted ideas from the preceding assistant offer, not model arguments. */
  requestedIdeas?: readonly GiftRecommendationSuggestion[];
}): Promise<string> {
  try {
    const ownedPerson = await findOwnedGiftPerson(input.userId, input.personId);
    if (!ownedPerson) return JSON.stringify({ error: "person_not_available" });

    const occasion = boundedString(input.args.occasion, 80) ?? "general";
    const amount = typeof input.args.budget_amount === "number" && Number.isFinite(input.args.budget_amount)
      && input.args.budget_amount >= 0 && input.args.budget_amount <= 1_000_000_000
        ? input.args.budget_amount
        : null;
    if (input.requestedIdeas) {
      if (!input.requestedIdeas.length) return JSON.stringify({ error: "previous_selection_unavailable", ideas: [] });
      const result = await attachProductOffers({
        suggestions: input.requestedIdeas.slice(0, 5),
        budget: { amount, currency: boundedString(input.args.budget_currency, 12) },
        locale: input.locale,
        privateTerms: [ownedPerson.name],
        signal: input.signal,
        offersPerIdea: 1,
      });
      return JSON.stringify({ ideas: result.suggestions, note: "Continue the already discussed ideas. Concrete product links only; do not generate a new generic list." });
    }
    const source = await loadGiftIntelligenceSource(ownedPerson);
    const result = await runGiftRecommendationPipeline({
      ownedPerson,
      source,
      locale: input.locale,
      occasion,
      event: input.eventId ? { id: input.eventId, category: occasion, personId: ownedPerson.id } : null,
      budget: amount === null ? null : { amount, currency: boundedString(input.args.budget_currency, 12) },
      discoveryRequest: normalizeGiftDiscoveryRequest({}),
      surface: "chat",
      signal: input.signal ?? AbortSignal.timeout(GIFT_AI_TIMEOUT_MS),
      memoryGeneration: input.memoryGeneration ?? null,
    });
    // Keeps the gift page and the chat on the same set of shown ideas.
    await saveGiftIdeas(ownedPerson, occasion, input.locale, result.ideas).catch(() => {
      logOperationalWarning("assistant-chat", "gift-tool-cache-skipped");
    });
    return JSON.stringify({
      ideas: result.suggestions.map((idea) => ({
        title: idea.title,
        why: idea.why,
        category: idea.category,
        estimatedPrice: idea.estimatedPrice,
        currency: idea.currency,
        confidence: idea.confidence,
        cautions: idea.cautions,
        offers: idea.offers ?? [],
        offer: idea.offer
          ? { productName: idea.offer.productName, merchant: idea.offer.merchant, url: idea.offer.url, price: idea.offer.price, currency: idea.offer.currency, checkedAt: idea.offer.checkedAt, urlOrigin: idea.offer.provenance.origin, availability: idea.offer.provenance.availability, productConfirmation: idea.offer.provenance.productConfirmation, priceFreshness: idea.offer.provenance.priceFreshness }
          : null,
      })),
      note: "estimatedPrice is a model estimate. An offer, when present, is the exact page returned by live web search at checkedAt; availability, product match and price were not checked: you may share its exact url and price and must tell the user to check them before buying. Ideas without an offer have no product page: never write a URL for them (the app replaces any other URL with a search link).",
    });
  } catch (error) {
    if (error instanceof AiExecutionError && (error.code === "daily_ai_budget_exceeded" || error.code === "rate_limited")) {
      return JSON.stringify({ error: error.code });
    }
    logOperationalWarning("assistant-chat", "gift-tool-failed");
    return JSON.stringify({ error: "gift_tool_unavailable" });
  }
}
