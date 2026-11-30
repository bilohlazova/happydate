import { toSafeHttpUrl } from "./messageLinks.ts";

/** Server-owned tool output only; never use browser or model JSON as input. */
export function giftProductCards(result: string): string {
  try {
    const parsed = JSON.parse(result) as { ideas?: Array<{ title?: string; why?: string; offers?: Array<{ productName?: string; url?: string; imageUrl?: string | null; price?: number | null; currency?: string | null }> }> };
    if (!Array.isArray(parsed.ideas)) return "";
    let content = "";
    const clean = (value: string) => value.replace(/https?:\/\/\S+/gi, "").replace(/[\[\]<>\r\n]/g, " ").slice(0, 200);
    for (const idea of parsed.ideas.slice(0, 3)) {
      if (!idea.offers?.length) continue;
      let group = `\n\n${clean(idea.title ?? "")}\n${clean(idea.why ?? "")}\n`;
      for (const offer of idea.offers.slice(0, 3)) {
        const url = offer.url ? toSafeHttpUrl(offer.url) : null;
        if (!url || url.protocol !== "https:") continue;
        const label = clean(offer.productName ?? url.hostname) + (typeof offer.price === "number" ? ` — ${offer.price} ${clean(offer.currency ?? "")}` : "");
        const link = `[${label}](${url.href})\n`;
        const photo = offer.imageUrl?.startsWith("/api/gift-product-image?") ? `[![${clean(offer.productName ?? "")}](${offer.imageUrl})](${url.href})\n` : "";
        // Optional photos never displace product links or break the DB limit.
        if (content.length + group.length + photo.length + link.length < 5200) group += photo;
        if (content.length + group.length + link.length < 6000) group += link;
      }
      if (content.length + group.length < 6200) content += group;
    }
    return content;
  } catch { return ""; }
}
