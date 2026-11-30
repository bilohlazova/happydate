import { lookup } from "node:dns/promises";
import { BlockList, isIP } from "node:net";
import { request } from "node:https";
import { normalizeGiftHttpsUrl } from "./giftLinkUrl.ts";

const blocked = new BlockList();
for (const [ip, prefix] of [["0.0.0.0", 8], ["10.0.0.0", 8], ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.168.0.0", 16], ["100.64.0.0", 10], ["192.0.0.0", 24], ["198.18.0.0", 15], ["224.0.0.0", 3]] as const) blocked.addSubnet(ip, prefix, "ipv4");

// Only globally routable IPv4 connections. Pin the resolved address to prevent
// DNS rebinding; redirects are deliberately rejected rather than followed.
export function isPublicProductAddress(address: string): boolean {
  return isIP(address) === 4 && !blocked.check(address, "ipv4");
}

export function productImageFromHtml(html: string, pageUrl: string): string | null {
  for (const tag of html.match(/<meta\b[^>]*>/gi) ?? []) {
    const attrs = Object.fromEntries([...tag.matchAll(/([\w:-]+)\s*=\s*["']([^"']*)["']/g)].map((m) => [m[1].toLowerCase(), m[2]]));
    if (!/^(og:image|twitter:image)$/i.test(attrs.property ?? attrs.name ?? "")) continue;
    try {
      const image = new URL((attrs.content ?? "").replace(/&amp;/g, "&"), pageUrl);
      if (normalizeGiftHttpsUrl(image.href) && !image.username && !image.password && !isIP(image.hostname) && image.hostname.includes(".")) return image.href;
    } catch { /* Missing or malformed merchant metadata. */ }
  }
  return null;
}

export function isAvailableProductHtml(html: string): boolean {
  const product = /"@type"\s*:\s*(?:"Product"|\[[^\]]*"Product")/i.test(html)
    || /<meta\b[^>]*(?:property|name)=["']og:type["'][^>]*content=["'](?:product|product.item)["']/i.test(html);
  return product && !/schema\.org\/(?:OutOfStock|SoldOut|Discontinued)/i.test(html);
}

export async function fetchPublicResource(value: string, kind: "page" | "image", signal?: AbortSignal): Promise<{ data: Buffer; contentType: string } | null> {
  const normalized = normalizeGiftHttpsUrl(value);
  if (!normalized) return null;
  const url = new URL(normalized);
  if (url.username || url.password || (url.port && url.port !== "443")) return null;
  try {
    const addresses = await lookup(url.hostname, { all: true, family: 4 });
    if (!addresses.length || addresses.some(({ address }) => !isPublicProductAddress(address))) return null;
    return await new Promise((resolve) => {
      const req = request(url, {
        signal, family: 4,
        lookup: (_host, _options, callback) => callback(null, addresses[0].address, 4),
        headers: { Accept: kind === "page" ? "text/html" : "image/avif,image/webp,image/png,image/jpeg,image/gif", "User-Agent": "HappyDate/1.0 product-preview" },
      }, (res) => {
        const contentType = res.headers["content-type"]?.split(";")[0].trim().toLowerCase() ?? "";
        const allowed = kind === "page" ? contentType === "text/html" : ["image/jpeg", "image/png", "image/webp", "image/gif", "image/avif"].includes(contentType);
        if (res.statusCode !== 200 || !allowed) { res.destroy(); resolve(null); return; }
        const chunks: Buffer[] = [];
        let size = 0;
        res.on("data", (chunk: Buffer) => {
          size += chunk.length;
          if (size > (kind === "page" ? 1_000_000 : 2_000_000)) { res.destroy(); resolve(null); }
          else chunks.push(chunk);
        });
        res.on("end", () => resolve({ data: Buffer.concat(chunks), contentType }));
        res.on("error", () => resolve(null));
      });
      req.setTimeout(4000, () => { req.destroy(); resolve(null); });
      req.on("error", () => resolve(null));
      req.end();
    });
  } catch { return null; }
}

export async function inspectProductPage(value: string, signal?: AbortSignal): Promise<{ url: string; image: string | null } | null> {
  const resource = await fetchPublicResource(value, "page", signal);
  if (!resource) return null;
  const html = resource.data.toString("utf8");
  return isAvailableProductHtml(html) ? { url: value, image: productImageFromHtml(html, value) } : null;
}
