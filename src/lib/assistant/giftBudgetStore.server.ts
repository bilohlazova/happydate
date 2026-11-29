import "server-only";
import type { SupabaseClient } from "@supabase/supabase-js";
import { logOperationalWarning } from "@/lib/observability/safeLogger";
import type { BudgetPersonAttribution, BudgetStatement, GiftOccasionKey, StoredGiftBudgetRecord } from "./giftBudgetMemory";

/**
 * HD-MEM-002 structured gift budgets (public.happy_gift_budgets).
 *
 * Off unless HAPPY_GIFT_BUDGET_STORE=1, so the release candidate behaviour
 * (read-time budgets from chat text) stays the default and rollback is one env
 * change. Every call uses the caller's RLS client: reads are owner-only by RLS
 * plus an explicit user_id filter; the only write path is the SECURITY DEFINER
 * RPC, which re-checks person, event and source-turn ownership against
 * auth.uid(). Never the service role. Failures degrade to "nothing stored".
 */
export function isGiftBudgetStoreEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env.HAPPY_GIFT_BUDGET_STORE?.trim() === "1";
}

const STORED_LIMIT = 200;
const OCCASIONS = new Set<GiftOccasionKey>(["birthday", "christmas", "anniversary", "name_day", "valentines", "wedding", "mothers_day", "fathers_day"]);
const ATTRIBUTIONS = new Set<BudgetPersonAttribution>(["explicit_scope", "named_in_message", "follow_up"]);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DATE = /^\d{4}-\d{2}-\d{2}$/;

function num(value: unknown): number | null {
  const parsed = typeof value === "number" ? value : typeof value === "string" ? Number(value) : Number.NaN;
  return Number.isFinite(parsed) ? parsed : null;
}

function str(value: unknown): string | null {
  return typeof value === "string" && value ? value : null;
}

export function mapStoredGiftBudgetRow(row: Record<string, unknown>): StoredGiftBudgetRecord | null {
  const id = str(row.id);
  const statedAt = str(row.stated_at);
  const status = row.status;
  if (!id || !statedAt || (status !== "active" && status !== "cleared" && status !== "superseded")) return null;
  const occasion = str(row.occasion);
  const attribution = str(row.person_attribution);
  const source = row.source_type === "gift_page" ? "gift_page" : row.source_type === "chat_message" ? "chat_message" : null;
  if (!source || !attribution || !ATTRIBUTIONS.has(attribution as BudgetPersonAttribution)) return null;
  // Superseded rows exist only for chat sources and are used only to skip their source turn.
  if (status === "superseded" && (source !== "chat_message" || !str(row.source_turn_id))) return null;
  const amount = num(row.amount_max);
  if (status === "active" && (amount === null || amount <= 0)) return null;
  return {
    id,
    kind: status === "cleared" ? "clear" : status === "superseded" ? "superseded" : "budget",
    amount: status === "active" ? amount : null,
    minAmount: status === "active" ? num(row.amount_min) : null,
    currency: status === "active" ? str(row.currency) : null,
    occasion: occasion && OCCASIONS.has(occasion as GiftOccasionKey) ? (occasion as GiftOccasionKey) : null,
    eventId: str(row.event_id),
    occurrenceDate: str(row.occurrence_date),
    validUntil: str(row.valid_until),
    source,
    sourceTurnId: str(row.source_turn_id),
    attribution: attribution as BudgetPersonAttribution,
    statedAt,
  };
}

/** Table not deployed (migration absent or rolled back): no tombstone can exist, so read-time budgets are safe. */
const MISSING_TABLE_CODES = new Set(["42P01", "PGRST205", "PGRST200"]);

export type StoredGiftBudgetRead =
  | { status: "ok"; records: StoredGiftBudgetRecord[] }
  | { status: "missing"; records: [] }
  | { status: "error"; records: [] };

/**
 * Active budgets, "forget" tombstones and superseded chat rows (dedupe only) for
 * one person. "missing" = the table does not exist; "error" = it may exist but
 * could not be read, so a tombstone may be hidden: callers must fail closed.
 */
export async function readStoredGiftBudgets(input: {
  client: SupabaseClient;
  userId: string;
  personId: string;
  /** "tombstones": with the flag off only "forget" rows are read (deny list). */
  mode?: "all" | "tombstones";
}): Promise<StoredGiftBudgetRead> {
  try {
    const statuses = input.mode === "tombstones" ? ["cleared"] : ["active", "cleared", "superseded"];
    const { data, error } = await input.client.from("happy_gift_budgets")
      .select("id,status,amount_min,amount_max,currency,occasion,event_id,occurrence_date,valid_until,source_type,source_turn_id,person_attribution,stated_at")
      .eq("user_id", input.userId)
      .eq("person_id", input.personId)
      .in("status", statuses)
      .order("stated_at", { ascending: false })
      .limit(STORED_LIMIT);
    if (error) {
      const code = typeof (error as { code?: unknown }).code === "string" ? (error as { code: string }).code : "";
      if (MISSING_TABLE_CODES.has(code)) return { status: "missing", records: [] };
      throw error;
    }
    const records = ((data ?? []) as Array<Record<string, unknown>>)
      .map(mapStoredGiftBudgetRow)
      .filter((record): record is StoredGiftBudgetRecord => record !== null);
    return { status: "ok", records };
  } catch {
    logOperationalWarning("assistant-chat", "gift-budget-store-read-failed");
    return { status: "error", records: [] };
  }
}

/** Active budgets, tombstones and superseded chat rows; [] when unavailable. */
export async function loadStoredGiftBudgets(input: {
  client: SupabaseClient;
  userId: string;
  personId: string;
}): Promise<StoredGiftBudgetRecord[]> {
  return (await readStoredGiftBudgets(input)).records;
}

export type RecordGiftBudgetInput = {
  client: SupabaseClient;
  personId: string;
  /** null = "forget the budget" for this scope. */
  statement: BudgetStatement | null;
  occasion: GiftOccasionKey | null;
  eventId: string | null;
  occurrenceDate: string | null;
  statedAt: string;
  attribution: BudgetPersonAttribution;
} & (
  | { source: "chat_message"; sourceTurnId: string }
  | { source: "gift_page"; sourceRequestId: string }
);

/**
 * Records one user-stated budget (or a tombstone). Idempotent per source turn /
 * page request. Returns the row id, or null when nothing was stored (store off,
 * a late statement that changes nothing, or any error — logged without data).
 */
export async function recordGiftBudget(input: RecordGiftBudgetInput): Promise<string | null> {
  const sourceRef = input.source === "chat_message" ? input.sourceTurnId : input.sourceRequestId;
  if (!UUID.test(input.personId) || !UUID.test(sourceRef)) return null;
  if (input.eventId !== null && !UUID.test(input.eventId)) return null;
  if (input.occurrenceDate !== null && !DATE.test(input.occurrenceDate)) return null;
  const amount = input.statement?.amount ?? null;
  const currency = input.statement?.currency ?? null;
  try {
    const { data, error } = await input.client.rpc("record_happy_gift_budget", {
      p_person_id: input.personId,
      p_source_type: input.source,
      p_person_attribution: input.attribution,
      p_stated_at: input.statedAt,
      p_amount_max: amount,
      p_amount_min: input.statement?.minAmount ?? null,
      p_currency: currency && /^[A-Z]{3}$/.test(currency) ? currency : null,
      p_occasion: input.occasion,
      p_event_id: input.eventId,
      p_occurrence_date: input.occurrenceDate,
      p_source_turn_id: input.source === "chat_message" ? input.sourceTurnId : null,
      p_source_request_id: input.source === "gift_page" ? input.sourceRequestId : null,
    });
    if (error) throw error;
    return typeof data === "string" ? data : null;
  } catch (error) {
    logOperationalWarning("assistant-chat", "gift-budget-store-write-skipped", {
      category: error && typeof error === "object" && "code" in error ? String((error as { code?: unknown }).code).slice(0, 8) : "unknown",
    });
    return null;
  }
}
