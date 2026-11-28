import "server-only";
import type { SupabaseClient } from "@supabase/supabase-js";
import { logOperationalWarning } from "@/lib/observability/safeLogger";
import { buildGiftBudgetMemory, type BudgetSourceTurn, type GiftBudgetEntry, type GiftOccasionKey } from "./giftBudgetMemory";

const BUDGET_TURN_LIMIT = 150;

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
  try {
    const [current, legacy] = await Promise.all([
      input.client.from("happy_chat_turns")
        .select("user_message,created_at")
        .eq("user_id", input.userId).eq("person_id", input.personId)
        .order("created_at", { ascending: false }).limit(BUDGET_TURN_LIMIT),
      input.client.from("person_happy_conversations")
        .select("user_message,created_at")
        .eq("user_id", input.userId).eq("person_id", input.personId)
        .order("created_at", { ascending: false }).limit(BUDGET_TURN_LIMIT),
    ]);
    const turns: BudgetSourceTurn[] = [];
    for (const result of [current, legacy]) {
      if (result.error) continue;
      for (const row of (result.data ?? []) as Array<{ user_message?: unknown; created_at?: unknown }>) {
        if (typeof row.user_message === "string" && typeof row.created_at === "string") {
          turns.push({ userMessage: row.user_message, createdAt: row.created_at });
        }
      }
    }
    return buildGiftBudgetMemory({ turns, currentOccasion: input.currentOccasion, now: input.now });
  } catch {
    logOperationalWarning("assistant-chat", "gift-budget-memory-skipped");
    return [];
  }
}
