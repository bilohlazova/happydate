import { verifyProductImageUrl } from "@/lib/gifts/productImage.server";
import { fetchPublicResource } from "@/lib/gifts/productPage.server";

export const runtime = "nodejs";
export const maxDuration = 10;

// Signed, bounded, public raster assets only. No user cookies, authorization,
// referrer or browser IP is forwarded to the merchant. Every redirect is independently checked.
export async function GET(request: Request) {
  const params = new URL(request.url).searchParams;
  const url = params.get("url") ?? "";
  const sig = params.get("sig") ?? "";
  if (!verifyProductImageUrl(url, sig)) return new Response(null, { status: 403 });
  const resource = await fetchPublicResource(url, "image", AbortSignal.any([request.signal, AbortSignal.timeout(6000)]));
  if (!resource) return new Response(null, { status: 404 });
  return new Response(new Uint8Array(resource.data), { headers: {
    "Content-Type": resource.contentType,
    "X-Content-Type-Options": "nosniff",
    "Cache-Control": "public, max-age=3600, s-maxage=86400",
    "Content-Security-Policy": "default-src 'none'; sandbox",
  } });
}
