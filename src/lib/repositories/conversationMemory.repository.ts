import { supabase } from "@/lib/supabaseClient";

export type ConversationErasureResult = { removed: number; generation: number | null };

/**
 * HD-PRIV-001: owner-scoped erasure of HappyBot's conversation memory (chat turns,
 * legacy person conversations, summaries, chat shown ideas, conversation-derived
 * proposals and the facts confirmed from them). Gift-page budgets, people, events,
 * notes and manually added facts stay. Bumps the memory generation, so requests that
 * were already running cannot write erased content back.
 */
export async function forgetMyHappyConversations(): Promise<ConversationErasureResult> {
  const { data, error } = await supabase.rpc("forget_my_happy_conversations");
  if (error) throw new Error("Conversation memory could not be deleted");
  if (typeof data === "number" && Number.isFinite(data)) return { removed: data, generation: null };
  const result = (data ?? {}) as Record<string, unknown>;
  const count = (key: string) => (typeof result[key] === "number" && Number.isFinite(result[key]) ? (result[key] as number) : 0);
  const removed = ["turns", "legacy_turns", "summaries", "shown_ideas", "proposals", "facts"].reduce((sum, key) => sum + count(key), 0);
  const generation = typeof result.generation === "number" && Number.isSafeInteger(result.generation) ? result.generation : null;
  return { removed, generation };
}
