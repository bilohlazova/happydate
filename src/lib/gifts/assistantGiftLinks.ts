import { MAX_GIFT_LINK_URL_LENGTH, normalizeGiftHttpsUrl } from "./giftLinkUrl.ts";
import { tokenizeMessageLinks } from "../assistant/messageLinks.ts";
import { isGiftSearchUrl } from "../assistant/assistantLinkGuard.ts";

export const MAX_ASSISTANT_GIFT_LINKS = 9;

/**
 * Product links offered for "save to person" under an assistant reply.
 *
 * Uses the SAME tokenizer as the rendered message (messageLinks), so the saved
 * URL is byte-for-byte the URL the user saw and clicked. The previous private
 * regex kept markdown residue ("…/p1)**", "…/p1**", "%60") and saved broken
 * links even when the original page was real. Search links added by the link
 * guard are not products and are never offered for saving.
 */
export function extractAssistantGiftLinks(content: string): string[] {
  const links: string[] = [];
  const seen = new Set<string>();

  for (const token of tokenizeMessageLinks(content.replace(/!\[[^\]]*\]\(\/api\/gift-product-image\?[^\s)]+\)/g, ""))) {
    if (token.type !== "link") continue;
    if (token.href.length > MAX_GIFT_LINK_URL_LENGTH || isGiftSearchUrl(token.href)) continue;
    const normalized = normalizeGiftHttpsUrl(token.href);
    if (!normalized || seen.has(normalized)) continue;
    seen.add(normalized);
    links.push(normalized);
    if (links.length === MAX_ASSISTANT_GIFT_LINKS) break;
  }

  return links;
}

export function giftLinkHost(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return url;
  }
}
