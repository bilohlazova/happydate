import "server-only";
import type { SupabaseClient } from "@supabase/supabase-js";
import { applicableGiftBudget, occasionFromCategory, type GiftBudgetEntry, type GiftOccasionKey } from "@/lib/assistant/giftBudgetMemory";
import { loadPersonGiftBudgetMemory } from "@/lib/assistant/giftBudgetMemory.server";
import { isGiftBudgetStoreEnabled, recordGiftBudget } from "@/lib/assistant/giftBudgetStore.server";
import { decidePageGiftBudget, type PageBudgetUsed } from "./pageGiftBudget";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DATE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * /gift/start budget (HD-MEM-002 Phase C).
 *
 * 1. A budget the user answered in this request is the budget. With the store
 *    on, it is recorded for the owner-verified person (source gift_page,
 *    idempotent per budgetAnswerId) so HappyBot sees it in every chat.
 * 2. Otherwise the single budget that applies from memory (chat statements and
 *    earlier page answers, for this person and occasion/event) is used.
 * 3. Otherwise no budget: the discovery panel asks. The amount the browser
 *    sends without an answer (the old form default) is ignored.
 */
export async function resolvePageGiftBudget(input: {
  rls: { client: SupabaseClient } | null;
  userId: string;
  personId: string;
  occasion: string;
  event: { id?: unknown; category?: unknown; date?: unknown } | null;
  requestedBudget: { amount?: unknown; currency?: unknown } | null;
  answeredBudget: number | null;
  budgetAnswerId: unknown;
  now?: Date;
}): Promise<{ budget: { amount: number; currency: string } | null; used: PageBudgetUsed | null }> {
  const eventId = typeof input.event?.id === "string" && UUID.test(input.event.id) ? input.event.id : null;
  const occurrenceDate = typeof input.event?.date === "string" && DATE.test(input.event.date.slice(0, 10)) ? input.event.date.slice(0, 10) : null;
  const category = typeof input.event?.category === "string" ? input.event.category : input.occasion;
  const occasion: GiftOccasionKey | null = occasionFromCategory(category) ?? occasionFromCategory(input.occasion);

  let memory: GiftBudgetEntry[] = [];
  if (input.answeredBudget === null && input.rls && isGiftBudgetStoreEnabled()) {
    memory = (await loadPersonGiftBudgetMemory({
      client: input.rls.client,
      userId: input.userId,
      personId: input.personId,
      currentOccasion: occasion,
      currentEventId: eventId,
      currentOccurrenceDate: occurrenceDate,
      now: input.now,
    })).entries;
  }
  const decision = decidePageGiftBudget({
    requestedBudget: input.requestedBudget,
    answeredBudget: input.answeredBudget,
    remembered: applicableGiftBudget(memory),
    rememberedEntry: memory.find((entry) => entry.applicability === "applies") ?? null,
  });

  if (decision.record && input.rls && isGiftBudgetStoreEnabled()) {
    const answerId = typeof input.budgetAnswerId === "string" && UUID.test(input.budgetAnswerId) ? input.budgetAnswerId : crypto.randomUUID();
    await recordGiftBudget({
      client: input.rls.client,
      personId: input.personId,
      statement: { amount: decision.record.amount, minAmount: null, currency: decision.record.currency, occasion },
      occasion,
      eventId,
      occurrenceDate,
      statedAt: (input.now ?? new Date()).toISOString(),
      attribution: "explicit_scope",
      source: "gift_page",
      sourceRequestId: answerId,
    });
  }
  return { budget: decision.budget, used: decision.used };
}
