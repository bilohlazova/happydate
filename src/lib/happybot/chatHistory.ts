import type { ChatMessage } from "../../components/chat-assistant/types.ts";
import type { ChatScopeInput } from "../assistant/chatScope.contract.ts";
import type { ChatGiftRequestInput } from "../assistant/chatOwnership.ts";
import { createAssistantLinkPolicy, guardAssistantLinks, isGuardedBehaviorVersion } from "../assistant/assistantLinkGuard.ts";

/**
 * Pure rules of the unified HappyBot history (HD-CHAT-002 Phase 1C). No React, no I/O.
 *
 * Source of truth: `happy_chat_turns` (written only by the trusted server, owner-readable by RLS).
 * Segments: global / person. What storage cannot tell apart is never restored into a segment:
 * - a turn is stored with the request scope; gift chats are stored as scope "global" (with the person
 *   id when known), event/task chats under their own scope. Without an event/task/gift column
 *   (no migration in this phase) those cannot be told from a plain global chat, so
 * - global segment  = scope "global" AND (no person id OR written at behavior version >=
 *   assistant-2026-11-28.1): since then the server attributes plain global chats to the person they
 *   are about and stores gift-flow chats as scope "event"; older global rows with a person id may be
 *   gift chats and are never restored;
 * - person segment  = scope "person" AND that person id;
 * - gift, event and task conversations are not restored (they stay in server-side memory only).
 * History is only displayed and sent as conversation context of its OWN segment; it is never
 * written to long-term memory from here.
 */

export type StoredChatTurn = {
  id: string;
  userId: string;
  personId: string | null;
  scope: "global" | "person" | "event" | "task";
  userMessage: string;
  happyResponse: string;
  createdAt: string;
  /** behavior_version of the stored reply; replies older than the link guard are re-guarded on restore. */
  behaviorVersion?: string | null;
};

export type HistorySegment = { kind: "global" } | { kind: "person"; personId: string };

/** Two copies of one exchange (dual write, retry) are the same turn if they are this close in time. */
export const DUPLICATE_TURN_WINDOW_MS = 120_000;

/** Segment whose stored history may be restored into a conversation, or `null` if it cannot be confirmed. */
export function historySegmentFor(scope: ChatScopeInput | undefined, giftRequest: ChatGiftRequestInput): HistorySegment | null {
  if (giftRequest) return null;
  if (!scope || scope.type === "global") return { kind: "global" };
  if (scope.type === "person") return { kind: "person", personId: scope.personId };
  return null;
}

export function turnBelongsToSegment(turn: StoredChatTurn, segment: HistorySegment, ownerId: string): boolean {
  if (turn.userId !== ownerId) return false;
  // A global turn with a person id belongs to the global history only if it was written by a server that
  // stores gift-flow chats as scope "event" (behavior version >= the link guard). Older such rows may be
  // gift-flow conversations and stay out, exactly as HD-CHAT-002 Phase 1C decided.
  if (segment.kind === "global") return turn.scope === "global" && (turn.personId === null || isGuardedBehaviorVersion(turn.behaviorVersion));
  return turn.scope === "person" && turn.personId === segment.personId;
}

const normalize = (text: string) => text.replace(/\s+/g, " ").trim();
const exchangeKey = (turn: Pick<StoredChatTurn, "personId" | "userMessage" | "happyResponse">) =>
  `${turn.personId ?? ""}\u0000${normalize(turn.userMessage)}\u0000${normalize(turn.happyResponse)}`;
const time = (turn: { createdAt: string }) => Date.parse(turn.createdAt);
const byTime = (a: StoredChatTurn, b: StoredChatTurn) => time(a) - time(b) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

/** Oldest first; of copies of the same exchange within the window only the earliest is kept. */
export function dedupeTurns(turns: readonly StoredChatTurn[]): StoredChatTurn[] {
  const kept: StoredChatTurn[] = [];
  const lastKeptAt = new Map<string, number>();
  for (const turn of [...turns].sort(byTime)) {
    const key = exchangeKey(turn);
    const previous = lastKeptAt.get(key);
    if (previous !== undefined && Math.abs(time(turn) - previous) <= DUPLICATE_TURN_WINDOW_MS) continue;
    lastKeptAt.set(key, time(turn));
    kept.push(turn);
  }
  return kept;
}

/**
 * Legacy `person_happy_conversations` rows are a person-only duplicate store. Rows already present in
 * `happy_chat_turns` are dropped; older ones (before that table existed) are kept. Newest first.
 */
export function mergeLegacyTurns(primary: readonly StoredChatTurn[], legacy: readonly StoredChatTurn[]): StoredChatTurn[] {
  const merged = dedupeTurns(primary);
  for (const row of legacy) {
    const duplicate = merged.some((turn) => exchangeKey(turn) === exchangeKey(row) && Math.abs(time(turn) - time(row)) <= DUPLICATE_TURN_WINDOW_MS);
    if (!duplicate) merged.push(row);
  }
  return dedupeTurns(merged).reverse();
}

/**
 * Replies stored before the server link guard can carry model-invented product URLs (production:
 * 404 pages, placeholder ids). Restoring them verbatim made those links clickable and saveable
 * again and sent them back to the model. They are re-guarded with the only evidence still known
 * for an old reply: URLs the user typed in that exchange. Everything else becomes a search link.
 */
export function restoredAssistantText(turn: Pick<StoredChatTurn, "userMessage" | "happyResponse" | "behaviorVersion">, locale = "en"): string {
  if (isGuardedBehaviorVersion(turn.behaviorVersion)) return turn.happyResponse;
  return guardAssistantLinks(turn.happyResponse, createAssistantLinkPolicy({ locale, userMessages: [turn.userMessage] })).text;
}

export function turnsToMessages(turns: readonly StoredChatTurn[], locale = "en"): ChatMessage[] {
  return turns.flatMap((turn): ChatMessage[] => [
    { id: `history-${turn.id}-user`, role: "user", content: turn.userMessage, personId: turn.personId, status: "complete" },
    { id: `history-${turn.id}-assistant`, role: "assistant", content: restoredAssistantText(turn, locale), personId: turn.personId, status: "complete" },
  ]);
}

/**
 * Puts restored history in front of what the user already did in this conversation. A restored exchange
 * that is also in the live messages (it was saved while the history was loading) is not shown twice.
 */
export function mergeHydratedHistory(history: readonly ChatMessage[], live: readonly ChatMessage[]): ChatMessage[] {
  const liveExchanges = new Set<string>();
  for (let index = 0; index < live.length - 1; index += 1) {
    const [user, assistant] = [live[index], live[index + 1]];
    if (user.role === "user" && assistant.role === "assistant") liveExchanges.add(`${normalize(user.content)}\u0000${normalize(assistant.content)}`);
  }
  const restored: ChatMessage[] = [];
  for (let index = 0; index < history.length; index += 2) {
    const [user, assistant] = [history[index], history[index + 1]];
    if (!user || !assistant) continue;
    if (liveExchanges.has(`${normalize(user.content)}\u0000${normalize(assistant.content)}`)) continue;
    restored.push(user, assistant);
  }
  return [...restored, ...live];
}
