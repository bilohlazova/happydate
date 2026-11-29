import type {
  GiftRecommendationCaution,
  GiftRecommendationSuggestion,
} from "../gift-intelligence";
import type { GiftDiscoveryPromptInput } from "../gift-discovery/index.ts";
import type { GiftDiscoveryAnswers } from "../gift-discovery/index.ts";
import {
  parseHappyLearningDetectV2Response,
} from "../happy-learning/happyLearningClient.ts";
import type { HappyLearningDetectionCandidate } from "../happy-learning/happyLearningDetectV2.types.ts";
import { normalizeAiRetryAfter } from "../assistant/aiAvailability.ts";

export interface LegacyGiftIdea {
  title?: unknown;
  explanation?: unknown;
  why?: unknown;
  price_range?: unknown;
}

export interface GiftSuggestionApiResponse {
  suggestions?: unknown;
  followUpQuestions?: unknown;
  discovery?: unknown;
  memoryCandidates?: unknown;
  ideas?: unknown;
  error?: unknown;
  cached?: unknown;
  retryAfter?: unknown;
  budgetUsed?: unknown;
}

/** The budget the server applied (HD-MEM-002); null when none applied. */
export type GiftBudgetUsed = {
  amount: number;
  currency: string;
  origin: "answered" | "remembered";
  statedOn: string | null;
};

export function normalizeGiftBudgetUsed(value: unknown): GiftBudgetUsed | null {
  if (!value || typeof value !== "object") return null;
  const raw = value as Record<string, unknown>;
  if (typeof raw.amount !== "number" || !Number.isFinite(raw.amount) || raw.amount <= 0) return null;
  if (typeof raw.currency !== "string" || !/^[A-Z]{3}$/.test(raw.currency)) return null;
  if (raw.origin !== "answered" && raw.origin !== "remembered") return null;
  const statedOn = typeof raw.statedOn === "string" && /^\d{4}-\d{2}-\d{2}$/.test(raw.statedOn) ? raw.statedOn : null;
  return { amount: raw.amount, currency: raw.currency, origin: raw.origin, statedOn };
}

export interface RequestGiftRecommendationsInput {
  personId: string;
  occasion: string;
  locale: string;
  /** Only a budget the user answered on this page; null lets the server use memory or ask. */
  budget?: {
    amount: number | null;
    currency: string | null;
  } | null;
  /** Id of the budget answer, for idempotent storage on retries. */
  budgetAnswerId?: string | null;
  event?: {
    id: string | null;
    category: string | null;
    date: string | null;
    personId: string | null;
  };
  discoveryAnswers?: GiftDiscoveryAnswers;
  skippedDiscoveryQuestions?: string[];
  signal?: AbortSignal;
}

export type GiftRecommendationsResult =
  | {
      ok: true;
      suggestions: GiftRecommendationSuggestion[];
      followUpQuestions: string[];
      discovery: GiftDiscoveryPromptInput | null;
      memoryCandidates: HappyLearningDetectionCandidate[];
      usedLegacyFallback: boolean;
      cached: boolean;
      budgetUsed: GiftBudgetUsed | null;
    }
  | {
      ok: false;
      error: "unauthorized" | "person_not_found" | "daily_ai_budget_exceeded" | "request_failed";
      retryAfter?: number;
    };

function text(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const normalized = value.replace(/\s+/g, " ").trim();
  return normalized || null;
}

function isStructuredSuggestion(value: unknown): value is GiftRecommendationSuggestion {
  if (!value || typeof value !== "object") return false;
  const suggestion = value as Record<string, unknown>;
  const learningEvidenceValid = !("learningEvidence" in suggestion) || (
    Array.isArray(suggestion.learningEvidence) && suggestion.learningEvidence.every((item) => {
      if (!item || typeof item !== "object") return false;
      const evidence = item as Record<string, unknown>;
      return typeof evidence.giftId === "string"
        && typeof evidence.giftTitle === "string"
        && (evidence.outcome === "liked" || evidence.outcome === "not_liked" || evidence.outcome === "unsure")
        && (evidence.note === null || typeof evidence.note === "string")
        && typeof evidence.confirmedAt === "string"
        && typeof evidence.category === "string"
        && (evidence.matchedBy === "text" || evidence.matchedBy === "category");
    })
  );
  return learningEvidenceValid && (
    typeof suggestion.title === "string" &&
    typeof suggestion.category === "string" &&
    typeof suggestion.why === "string" &&
    typeof suggestion.confidence === "string" &&
    Array.isArray(suggestion.personalizationSignals) &&
    Array.isArray(suggestion.cautions) &&
    ("estimatedPrice" in suggestion) &&
    ("currency" in suggestion)
  );
}

function followUpQuestions(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.map(text).filter((item): item is string => Boolean(item));
}

function isDiscoveryPromptInput(value: unknown): value is GiftDiscoveryPromptInput {
  if (!value || typeof value !== "object") return false;
  const discovery = value as Record<string, unknown>;
  return (
    typeof discovery.completionScore === "number" &&
    Array.isArray(discovery.remainingQuestions) &&
    Array.isArray(discovery.answeredQuestions) &&
    Array.isArray(discovery.missingSignals) &&
    typeof discovery.locale === "string"
  );
}

function discovery(value: unknown): GiftDiscoveryPromptInput | null {
  return isDiscoveryPromptInput(value) ? value : null;
}

function memoryCandidates(value: unknown): HappyLearningDetectionCandidate[] {
  return parseHappyLearningDetectV2Response({ candidates: value }).candidates;
}

export function mapLegacyIdeaToStructuredSuggestion(
  idea: LegacyGiftIdea,
): GiftRecommendationSuggestion | null {
  const title = text(idea.title);
  const why = text(idea.why) ?? text(idea.explanation);
  if (!title || !why) return null;

  const cautions: GiftRecommendationCaution[] = ["legacy_fallback", "limited_context"];
  return {
    title,
    category: "other",
    why,
    confidence: "low",
    estimatedPrice: null,
    currency: null,
    personalizationSignals: [],
    cautions,
  };
}

export function normalizeGiftSuggestionResponse(
  response: GiftSuggestionApiResponse,
): Omit<Extract<GiftRecommendationsResult, { ok: true }>, "cached" | "budgetUsed"> {
  if (Array.isArray(response.suggestions)) {
    return {
      ok: true,
      suggestions: response.suggestions.filter(isStructuredSuggestion),
      followUpQuestions: followUpQuestions(response.followUpQuestions),
      discovery: discovery(response.discovery),
      memoryCandidates: memoryCandidates(response.memoryCandidates),
      usedLegacyFallback: false,
    };
  }

  if (Array.isArray(response.ideas)) {
    return {
      ok: true,
      suggestions: response.ideas
        .map((idea) => mapLegacyIdeaToStructuredSuggestion(idea as LegacyGiftIdea))
        .filter((item): item is GiftRecommendationSuggestion => Boolean(item)),
      followUpQuestions: followUpQuestions(response.followUpQuestions),
      discovery: discovery(response.discovery),
      memoryCandidates: memoryCandidates(response.memoryCandidates),
      usedLegacyFallback: true,
    };
  }

  return {
    ok: true,
    suggestions: [],
    followUpQuestions: followUpQuestions(response.followUpQuestions),
    discovery: discovery(response.discovery),
    memoryCandidates: memoryCandidates(response.memoryCandidates),
    usedLegacyFallback: false,
  };
}

export async function requestGiftRecommendations(
  input: RequestGiftRecommendationsInput,
): Promise<GiftRecommendationsResult> {
  const { supabase } = await import("../supabaseClient.ts");
  const { data } = await supabase.auth.getSession();
  const token = data.session?.access_token;
  if (!token) return { ok: false, error: "unauthorized" };

  const response = await fetch("/api/ai/gift-suggestions", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({
      personId: input.personId,
      occasion: input.occasion,
      locale: input.locale,
      budget: input.budget ?? null,
      budgetAnswerId: input.budgetAnswerId ?? null,
      event: input.event,
      discoveryAnswers: input.discoveryAnswers,
      skippedDiscoveryQuestions: input.skippedDiscoveryQuestions,
    }),
    cache: "no-store",
    signal: input.signal,
  });

  const payload = await response.json().catch(() => ({})) as GiftSuggestionApiResponse;
  if (!response.ok) {
    if (response.status === 429 && payload.error === "daily_ai_budget_exceeded") {
      return {
        ok: false,
        error: "daily_ai_budget_exceeded",
        retryAfter: normalizeAiRetryAfter(payload.retryAfter, 3_600),
      };
    }
    const error = payload.error === "unauthorized" || payload.error === "person_not_found"
      ? payload.error
      : "request_failed";
    return { ok: false, error };
  }

  return {
    ...normalizeGiftSuggestionResponse(payload),
    cached: payload.cached === true,
    budgetUsed: normalizeGiftBudgetUsed(payload.budgetUsed),
  };
}
