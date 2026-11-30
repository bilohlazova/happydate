import { createHmac, timingSafeEqual } from "node:crypto";
import { normalizeGiftHttpsUrl } from "./giftLinkUrl.ts";

function signature(url: string, secret: string): string {
  return createHmac("sha256", secret).update(`happydate-product-image-v1\n${url}`).digest("hex");
}

export function productImageProxyUrl(url: string, secret = process.env.HAPPY_LEARNING_TOKEN_SECRET): string | null {
  const normalized = normalizeGiftHttpsUrl(url);
  if (!secret || !normalized) return null;
  return `/api/gift-product-image?url=${encodeURIComponent(normalized)}&sig=${signature(normalized, secret)}`;
}

export function verifyProductImageUrl(url: string, sig: string, secret = process.env.HAPPY_LEARNING_TOKEN_SECRET): boolean {
  if (!secret || !/^[a-f0-9]{64}$/.test(sig) || normalizeGiftHttpsUrl(url) !== url) return false;
  return timingSafeEqual(Buffer.from(sig, "hex"), Buffer.from(signature(url, secret), "hex"));
}
