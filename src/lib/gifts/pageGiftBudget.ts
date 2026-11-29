import type { GiftBudgetEntry } from "@/lib/assistant/giftBudgetMemory";

export type PageBudgetUsed = {
  amount: number;
  currency: string;
  /** answered: entered just now on this page; remembered: from chat or an earlier page answer. */
  origin: "answered" | "remembered";
  statedOn: string | null;
};

const PAGE_CURRENCY = "PLN";
const MAX_AMOUNT = 1_000_000;

function positiveAmount(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value > 0 && value <= MAX_AMOUNT ? Math.round(value) : null;
}

/**
 * Pure decision for the gift page budget (HD-MEM-002 Phase C, AC 8/9):
 * - the user's answer wins and is the only thing recorded;
 * - a browser amount counts only when it equals that answer (older clients
 *   always sent a 150 PLN default, which is not a user statement);
 * - otherwise the one remembered budget that applies, never recorded again;
 * - otherwise none.
 */
export function decidePageGiftBudget(input: {
  requestedBudget: { amount?: unknown; currency?: unknown } | null;
  answeredBudget: number | null;
  remembered: { amount: number; currency: string } | null;
  rememberedEntry: Pick<GiftBudgetEntry, "statedOn"> | null;
}): {
  budget: { amount: number; currency: string } | null;
  used: PageBudgetUsed | null;
  record: { amount: number; currency: string } | null;
} {
  const answered = positiveAmount(input.answeredBudget);
  if (answered !== null) {
    const requested = positiveAmount(input.requestedBudget?.amount);
    const requestedCurrency = typeof input.requestedBudget?.currency === "string" && /^[A-Z]{3}$/.test(input.requestedBudget.currency)
      ? input.requestedBudget.currency
      : null;
    const currency = requested === answered && requestedCurrency ? requestedCurrency : PAGE_CURRENCY;
    const budget = { amount: answered, currency };
    return { budget, used: { ...budget, origin: "answered", statedOn: null }, record: budget };
  }
  if (input.remembered) {
    return {
      budget: input.remembered,
      used: { ...input.remembered, origin: "remembered", statedOn: input.rememberedEntry?.statedOn ?? null },
      record: null,
    };
  }
  return { budget: null, used: null, record: null };
}
