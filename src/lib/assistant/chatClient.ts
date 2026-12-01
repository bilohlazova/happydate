import type { ChatMessage } from "../../components/chat-assistant/types.ts";
import { ASSISTANT_CHAT_LIMITS, type AssistantConversationItem } from "./chatContract.ts";

/** Keep all product choices in the context window instead of image signatures. */
export function compactAssistantProductHistory(content: string): string {
  if (!/\/api\/gift-product-image\?|(?:Варіант|Вариант|Option|Opcja)\s+\d+[.)]/u.test(content)) return content.trim();
  return content
    .replace(/\[!\[[^\]]*\]\([^)]*\)\]\([^)]*\)/g, "")
    .replace(/\[([^\]]+)\]\(https?:\/\/[^)]*\)/g, "$1")
    .split("\n").map((line) => line.trim().slice(0, 100)).filter(Boolean).join("\n");
}

export function buildConversationHistory(messages: ChatMessage[]): AssistantConversationItem[] {
  const eligible = messages
    .filter((message) => message.status !== "error" && message.status !== "streaming" && message.content.trim())
    .map(({ role, content }) => ({ role, content: (role === "assistant" ? compactAssistantProductHistory(content) : content.trim()).slice(0, ASSISTANT_CHAT_LIMITS.conversationContentLength) }));
  const limited = eligible.slice(-ASSISTANT_CHAT_LIMITS.conversationItems);
  const result: AssistantConversationItem[] = [];
  let characters = 0;

  for (let index = limited.length - 1; index >= 0; index -= 1) {
    const item = limited[index];
    if (characters + item.content.length > ASSISTANT_CHAT_LIMITS.conversationCharacters) break;
    result.unshift(item);
    characters += item.content.length;
  }
  return result;
}
