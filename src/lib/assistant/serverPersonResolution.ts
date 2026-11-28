/**
 * Server-side person resolution for the global HappyBot chat (ISSUE-02, Phase 1.1).
 *
 * Production evidence: 25 of 25 stored chat turns have person_id = null, yet 12
 * of them contain, as a whole word, the exact name of exactly one of the user's
 * people — a name the shared resolver matches. So the browser sent
 * "none": its people list was empty when the message left (context still
 * loading, or wiped when the events section failed). The browser value cannot
 * be relied on, so the server resolves again over its OWN owner-verified people
 * with the same deterministic rules:
 *
 *   - only when the browser said "none" (a browser "resolved" was already
 *     ownership-checked; "ambiguous" is never upgraded),
 *   - current message first; a follow-up without a name ("а що ще?") inherits
 *     the person of the nearest earlier USER message that names exactly one
 *     person, at most FOLLOW_UP_WINDOW user messages back, and stops at the
 *     first message that names someone else or is ambiguous,
 *   - never fuzzy similarity, never assistant text, never another user's data.
 */
import { resolveChatPerson, type ResolveChatPersonInput } from "../chat-person/resolveChatPerson.ts";

export const FOLLOW_UP_WINDOW = 4;

export type ServerPersonResolution =
  | { status: "resolved"; personId: string; via: "message" | "follow_up" }
  | { status: "ambiguous" }
  | { status: "none" };

export function resolvePersonOnServer(input: {
  message: string;
  /** Live conversation from the request; only role "user" items are read. */
  conversation: ReadonlyArray<{ role: string; content: string }>;
  people: ResolveChatPersonInput["people"];
}): ServerPersonResolution {
  if (!input.people.length) return { status: "none" };
  const current = resolveChatPerson({ userMessage: input.message, people: input.people });
  if (current.status === "resolved" && current.personId) return { status: "resolved", personId: current.personId, via: "message" };
  if (current.status === "ambiguous") return { status: "ambiguous" };
  const earlierUserMessages = input.conversation
    .filter((item) => item.role === "user")
    .map((item) => item.content)
    .reverse()
    .slice(0, FOLLOW_UP_WINDOW);
  for (const text of earlierUserMessages) {
    const earlier = resolveChatPerson({ userMessage: text, people: input.people });
    if (earlier.status === "resolved" && earlier.personId) return { status: "resolved", personId: earlier.personId, via: "follow_up" };
    if (earlier.status === "ambiguous") return { status: "ambiguous" };
  }
  return { status: "none" };
}
