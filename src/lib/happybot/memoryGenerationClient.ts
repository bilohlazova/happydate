/**
 * HD-PRIV-001 (browser side). The server tells the chat which memory generation
 * its context was built in (response header). The chat sends it back with the
 * next request; after an erasure the server ignores a conversation built in an
 * older generation. Erasing in this tab also drops every kept chat instance.
 * Keyed by the signed-in owner, so another account never inherits a value.
 */
export const MEMORY_GENERATION_HEADER = "x-happy-memory-generation";
export const MEMORY_ERASED_EVENT = "happydate:memory-erased";

const generations = new Map<string, number>();

export function rememberMemoryGeneration(ownerId: string | null | undefined, headerValue: string | null): void {
  if (!ownerId || headerValue === null) return;
  const value = Number(headerValue);
  if (Number.isSafeInteger(value) && value >= 0) generations.set(ownerId, value);
}

export function memoryGenerationFor(ownerId: string | null | undefined): number | undefined {
  return ownerId ? generations.get(ownerId) : undefined;
}

export function forgetMemoryGenerations(): void {
  generations.clear();
}

export function announceMemoryErased(ownerId: string, generation: number | null): void {
  if (generation !== null && Number.isSafeInteger(generation)) generations.set(ownerId, generation);
  if (typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent(MEMORY_ERASED_EVENT, { detail: { ownerId } }));
  }
}
