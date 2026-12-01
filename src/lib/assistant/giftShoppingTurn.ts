import type { AssistantConversationItem } from "./chatContract.ts";
import type { GiftRecommendationSuggestion } from "../gift-intelligence/giftIntelligence.types.ts";

/** These are suggestions already visible in this conversation, never saved facts. */
export function ideasFromAssistantList(content: string): GiftRecommendationSuggestion[] {
  const ideas: GiftRecommendationSuggestion[] = [];
  for (const match of content.slice(0, 8000).matchAll(/(?:^|\n)\s*(?:(?:(?:Варіант|Вариант|Option|Opcja)\s+)?\d{1,2}[.)]|[-•])\s+([^\n]+)/g)) {
    const line = match[1].replace(/\*\*/g, "").replace(/https?:\/\/\S+/gi, "");
    const parts = line.split(/\s+[—–]\s+/u);
    const title = parts.shift()?.replace(/[\[\]<>`]/g, "").trim().slice(0, 200);
    if (!title || title.length < 3) continue;
    ideas.push({ title, why: parts.join(" — ").slice(0, 400), category: "other", confidence: "low", estimatedPrice: null, currency: null, personalizationSignals: [], cautions: ["verify_availability"] });
    if (ideas.length === 5) break;
  }
  return ideas;
}

/** Intent is decided semantically by the model tool call, never by keywords. */
export function previousGiftIdeas(conversation: readonly AssistantConversationItem[], numbers: unknown = [], titles: unknown = []): GiftRecommendationSuggestion[] {
  const assistants = conversation.slice(-8).filter((turn) => turn.role === "assistant");
  for (let i = assistants.length - 1; i >= 0; i--) {
    const ideas = ideasFromAssistantList(assistants[i].content);
    if (!ideas.length) continue;
    if (!Array.isArray(numbers) || numbers.length === 0) {
      if (Array.isArray(titles) && titles.length) {
        return ideas.filter((idea) => titles.some((title) => typeof title === "string" && title.length >= 3 && idea.title.toLocaleLowerCase().includes(title.toLocaleLowerCase())));
      }
      return ideas;
    }
    const selected = [...new Set(numbers)].filter((n): n is number => Number.isInteger(n) && Number(n) >= 1 && Number(n) <= ideas.length);
    return selected.map((n) => ideas[n - 1]);
  }
  // A prior offer may describe a product in prose rather than a numbered list.
  // The model supplies the exact phrase it referred to; it must exist in the
  // preceding assistant text, so a missing reference never becomes a new list.
  if (Array.isArray(titles)) {
    const text = assistants.map((turn) => turn.content).join("\n").replace(/\s+/g, " ").toLocaleLowerCase();
    return titles.filter((title): title is string => typeof title === "string" && title.length >= 3 && title.length <= 200 && text.includes(title.replace(/\s+/g, " ").toLocaleLowerCase()))
      .slice(0, 5).flatMap((title) => ideasFromAssistantList(`1. ${title}`));
  }
  return [];
}

export const RESPOND_TO_USER_TOOL = {
  type: "function" as const,
  function: {
    name: "respond_to_user",
    description: "Reply normally when the user declines shopping, changes topic, asks a question, or needs a clarification. When also proposing a memory, include a respond_to_user call so the user receives a visible reply. Decide from the meaning of the whole conversation, never from a keyword list. Do not select this to repeat gift ideas or offer links again when the user has accepted that offer: call suggest_gifts instead.",
    strict: true,
    parameters: { type: "object", additionalProperties: false, properties: { reply: { type: "string", maxLength: 3000 } }, required: ["reply"] },
  },
};
