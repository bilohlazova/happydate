/**
 * HD-PRIV-001: memory generation (bumped by forget_my_happy_conversations).
 *
 * The database is the authority: triggers reject conversation-derived writes
 * whose generation is not the current one. The application only carries the
 * generation it observed when the request started, so a write that finishes
 * after an erasure is refused at write time, not at the start of the request.
 *
 * `null` means "not known": the migration is not deployed (the column does not
 * exist, so it must not be sent) or the read failed (the trigger then accepts
 * the write only for users who never erased their conversations).
 */
import type { SupabaseClient } from "@supabase/supabase-js";

export type MemoryGeneration = number | null;

export const MEMORY_GENERATION_HEADER = "x-happy-memory-generation";

/** Reads the caller's generation (RLS: own row only). 0 = never erased. */
export async function readMemoryGeneration(client: SupabaseClient, userId: string): Promise<MemoryGeneration> {
  try {
    const { data, error } = await client.from("happy_memory_epochs").select("generation").eq("user_id", userId).maybeSingle();
    // Table missing (not deployed) or unreadable: unknown. The trigger stays the authority.
    if (error) return null;
    const value = (data as { generation?: unknown } | null)?.generation;
    if (value === undefined || value === null) return 0;
    const parsed = typeof value === "number" ? value : Number(value);
    return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null;
  } catch {
    return null;
  }
}

/** Column to add to an insert, only when the generation is known. */
export function withMemoryGeneration<T extends Record<string, unknown>>(row: T, generation: MemoryGeneration): T & { memory_generation?: number } {
  return generation === null ? row : { ...row, memory_generation: generation };
}

/**
 * The browser's conversation is context the client kept in memory. After an
 * erasure (generation > 0) it is trusted only if the client proves it was
 * built in the current generation; otherwise it may hold erased messages and
 * is dropped for this request. Old clients send no generation.
 */
export function shouldDropClientConversation(current: MemoryGeneration, fromClient: unknown): boolean {
  if (current === null || current === 0) return false;
  return fromClient !== current;
}

export function parseClientMemoryGeneration(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
}
