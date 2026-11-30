/**
 * Reads the exact offer URLs out of the suggest_gifts tool result (the JSON the
 * server itself produced from validated product-search offers). Only these
 * become link evidence for the follow-up reply; anything malformed yields none.
 */
export function offerUrlsFromGiftToolResult(result: string): string[] {
  try {
    const parsed = JSON.parse(result) as { ideas?: Array<{ offers?: Array<{url?: unknown}>; offer?: { url?: unknown } | null }> };
    if (!Array.isArray(parsed.ideas)) return [];
    return parsed.ideas
      .flatMap((idea) => [...(idea?.offers ?? []).map((offer) => offer.url), idea?.offer?.url])
      .filter((url): url is string => typeof url === "string" && url.startsWith("https://"))
      .slice(0, 15);
  } catch {
    return [];
  }
}

/**
 * Fills the budget of a suggest_gifts call from budget memory only when the
 * model sent none. A budget the model passed (from the current message) always
 * wins; nothing is invented when memory has no single applicable budget.
 */
export function withDefaultBudget<T extends { budget_amount?: unknown; budget_currency?: unknown }>(
  args: T,
  fallback: { amount: number; currency: string } | null,
): T {
  const hasAmount = typeof args.budget_amount === "number" && Number.isFinite(args.budget_amount);
  if (hasAmount || !fallback) return args;
  return { ...args, budget_amount: fallback.amount, budget_currency: fallback.currency };
}

/**
 * Drops a budget the model passed but the user never stated (no invented
 * ceilings). `isStated` is giftBudgetMemory.isStatedBudgetAmount bound to the
 * user's own texts and budget memory of this request.
 */
export function withoutUnstatedBudget<T extends { budget_amount?: unknown; budget_currency?: unknown }>(
  args: T,
  isStated: (amount: unknown) => boolean,
): T {
  if (args.budget_amount === null || args.budget_amount === undefined) return args;
  return isStated(args.budget_amount) ? args : { ...args, budget_amount: null, budget_currency: null };
}
