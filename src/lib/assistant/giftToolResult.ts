/**
 * Reads the exact offer URLs out of the suggest_gifts tool result (the JSON the
 * server itself produced from validated product-search offers). Only these
 * become link evidence for the follow-up reply; anything malformed yields none.
 */
export function offerUrlsFromGiftToolResult(result: string): string[] {
  try {
    const parsed = JSON.parse(result) as { ideas?: Array<{ offer?: { url?: unknown } | null }> };
    if (!Array.isArray(parsed.ideas)) return [];
    return parsed.ideas
      .map((idea) => idea?.offer?.url)
      .filter((url): url is string => typeof url === "string" && url.startsWith("https://"))
      .slice(0, 10);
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
