import "server-only";
import type { SupabaseClient } from "@supabase/supabase-js";
import { logOperationalWarning } from "@/lib/observability/safeLogger";
import { BUDGET_PREFILTER_PG_REGEX, buildGiftBudgetMemory, latestBudgetClear, type BudgetSourceTurn, type GiftBudgetEntry, type GiftOccasionKey, type StoredGiftBudgetRecord } from "./giftBudgetMemory";
import { isGiftBudgetStoreEnabled, readStoredGiftBudgets, type StoredGiftBudgetRead } from "./giftBudgetStore.server";

/** Candidate (budget-mentioning) messages per person and table. Ordinary messages never count toward it. */
export const BUDGET_TURN_LIMIT = 100;
/** Used only if the server-side prefilter is rejected; then the newest messages of any kind are read. */
const UNFILTERED_FALLBACK_LIMIT = 200;

/**
 * Reads only the USER's messages already attributed to this person, through the
 * caller's RLS client (owner-only SELECT policies on both tables) AND an
 * explicit user_id filter. Never the service role, never another person's or
 * another user's rows, never assistant text. Any failure degrades to "no
 * budget", which makes HappyBot ask instead of guessing.
 */
export async function loadPersonGiftBudgets(input: {
  client: SupabaseClient;
  userId: string;
  personId: string;
  currentOccasion: GiftOccasionKey | null;
  now?: Date;
}): Promise<GiftBudgetEntry[]> {
  return (await loadPersonGiftBudgetMemory(input)).entries;
}

/**
 * Budgets for one person from every source: the user's attributed chat
 * messages (read-time) and, when HAPPY_GIFT_BUDGET_STORE=1, the structured
 * store (chat statements, /gift/start answers, "forget" tombstones).
 */
export async function loadPersonGiftBudgetMemory(input: {
  client: SupabaseClient;
  userId: string;
  personId: string;
  currentOccasion: GiftOccasionKey | null;
  currentEventId?: string | null;
  currentOccurrenceDate?: string | null;
  now?: Date;
  /** Defaults to HAPPY_GIFT_BUDGET_STORE; tests pass it explicitly. */
  includeStored?: boolean;
}): Promise<{ entries: GiftBudgetEntry[]; clearedAt: string | null }> {
  const includeStored = input.includeStored ?? isGiftBudgetStoreEnabled();
  try {
    const read = (table: "happy_chat_turns" | "person_happy_conversations", prefiltered: boolean) => {
      let query = input.client.from(table)
        .select("id,user_message,created_at")
        .eq("user_id", input.userId).eq("person_id", input.personId);
      if (prefiltered) query = query.filter("user_message", "imatch", BUDGET_PREFILTER_PG_REGEX);
      return query.order("created_at", { ascending: false }).limit(prefiltered ? BUDGET_TURN_LIMIT : UNFILTERED_FALLBACK_LIMIT);
    };
    const readWithFallback = async (table: "happy_chat_turns" | "person_happy_conversations") => {
      const filtered = await read(table, true);
      return filtered.error ? read(table, false) : filtered;
    };
    // Flag ON: every stored row. Flag OFF: still the "forget" tombstones, so the
    // read-time fallback can never bring back a budget the user cleared.
    const [current, legacy, storedRead] = await Promise.all([
      readWithFallback("happy_chat_turns"),
      readWithFallback("person_happy_conversations"),
      readStoredGiftBudgets({ client: input.client, userId: input.userId, personId: input.personId, mode: includeStored ? "all" : "tombstones" }),
    ]) as [Awaited<ReturnType<typeof readWithFallback>>, Awaited<ReturnType<typeof readWithFallback>>, StoredGiftBudgetRead];
    // The table may exist but could not be read: a tombstone may be hidden, so no
    // budget is used at all (HappyBot asks). Only a missing table allows read-time budgets.
    if (storedRead.status === "error") return { entries: [], clearedAt: null };
    const stored: StoredGiftBudgetRecord[] = storedRead.records;
    const turns: BudgetSourceTurn[] = [];
    for (const result of [current, legacy]) {
      if (result.error) continue;
      for (const row of (result.data ?? []) as Array<{ id?: unknown; user_message?: unknown; created_at?: unknown }>) {
        if (typeof row.user_message === "string" && typeof row.created_at === "string") {
          turns.push({ userMessage: row.user_message, createdAt: row.created_at, id: typeof row.id === "string" ? row.id : null });
        }
      }
    }
    const entries = buildGiftBudgetMemory({
      turns,
      stored,
      currentOccasion: input.currentOccasion,
      currentEventId: input.currentEventId ?? null,
      currentOccurrenceDate: input.currentOccurrenceDate ?? null,
      now: input.now,
    });
    return { entries, clearedAt: latestBudgetClear(stored) };
  } catch {
    logOperationalWarning("assistant-chat", "gift-budget-memory-skipped");
    return { entries: [], clearedAt: null };
  }
}
