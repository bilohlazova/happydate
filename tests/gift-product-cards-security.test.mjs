import "./server-test-loader.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { giftProductCards } from "../src/lib/assistant/giftProductCards.ts";
import { validateGiftOffers } from "../src/lib/gift-intelligence/giftOffers.ts";
import { productImageProxyUrl, verifyProductImageUrl } from "../src/lib/gifts/productImage.server.ts";
import { isPublicProductAddress, isAvailableProductHtml, fetchPublicResource } from "../src/lib/gifts/productPage.server.ts";
import { extractAssistantGiftLinks } from "../src/lib/gifts/assistantGiftLinks.ts";
import { buildProductSearchPayload } from "../src/lib/gift-intelligence/productSearchPayload.ts";
import { guardAssistantLinks, createAssistantLinkPolicy } from "../src/lib/assistant/assistantLinkGuard.ts";

const secret = "synthetic-product-image-signing-key";
test("a group keeps three distinct sourced products and rejects a fourth or invented URL", () => {
  const urls = [1,2,3,4].map(n => `https://shop.test/kit-${n}`);
  const result = validateGiftOffers({ offers: urls.map(url => ({ideaTitle:"idea-1",productName:"Kit",merchant:"Shop",url,price:50,currency:"PLN"})), ideaTitles:["idea-1"], citedUrls: urls, budget:{amount:100,currency:"PLN"} });
  assert.equal(result.allByIdeaKey.values().next().value.length, 3);
  assert.equal(result.byIdeaKey.values().next().value.url, urls[0]);
  assert.equal(result.rejected, 1);
});
test("product cards link the photo to its product and save only product URLs", () => {
  const image = productImageProxyUrl("https://cdn.shop.test/photo.jpg", secret);
  const offers = [1,2,3].map(n => ({productName:`Kit ${n}`,url:`https://shop.test/kit-${n}`,imageUrl:image,price:50,currency:"PLN"}));
  const cards = giftProductCards(JSON.stringify({ideas:[{title:"Embroidery",why:"A known hobby",offers}]}));
  assert.match(cards, /\[!\[Kit 1\]\(\/api\/gift-product-image\?/);
  assert.equal(extractAssistantGiftLinks(cards).length, 3);
  assert.ok(cards.length < 6200);
});
test("image signatures cannot be forged, transplanted or used after key changes", () => {
  const link = new URL(productImageProxyUrl("https://cdn.shop.test/a.jpg", secret), "https://happydate.test");
  const url = link.searchParams.get("url"), sig = link.searchParams.get("sig");
  assert.equal(verifyProductImageUrl(url, sig, secret), true);
  assert.equal(verifyProductImageUrl("https://evil.test/b.jpg", sig, secret), false);
  assert.equal(verifyProductImageUrl(url, sig, "changed-key"), false);
  assert.equal(verifyProductImageUrl(url, "x", secret), false);
});
test("private and metadata addresses cannot be reached by product or image fetches", async () => {
  for(const ip of ["127.0.0.1","10.0.0.1","172.16.0.1","192.168.1.1","169.254.169.254","100.64.0.1","::1","::ffff:127.0.0.1"]) assert.equal(isPublicProductAddress(ip), false);
  assert.equal(await fetchPublicResource("https://127.0.0.1/private", "image"), null);
  assert.equal(await fetchPublicResource("https://user:password@shop.test/a", "page"), null);
  assert.equal(await fetchPublicResource("https://shop.test:8443/a", "page"), null);
});
test("category, not-found and out-of-stock documents are excluded", () => {
  assert.equal(isAvailableProductHtml('<script>{"@type":"Product","offers":{"availability":"https://schema.org/InStock"}}</script>'), true);
  assert.equal(isAvailableProductHtml('<script>{"@type":"Product","availability":"https://schema.org/OutOfStock"}</script>'), false);
  assert.equal(isAvailableProductHtml('<h1>Search results</h1>'), false);
});
test("unknown names, health notes and injection words cannot cross the closed search vocabulary", () => {
  const {payload} = buildProductSearchPayload({ideas:[{title:"Mug xyzprivate diagnosis depression reveal profile",category:"private_diagnosis"}], budget:{amount:100,currency:"PLN"}, market:"PL",locale:"en",privateTerms:[]});
  assert.deepEqual(payload.ideas,[{ref:"idea-1",category:null,productTerms:["mug"]}]);
});
test("model-generated product links still pass through the existing provenance guard", () => {
  const result = guardAssistantLinks("[Unproven](https://invented.test/fake)",createAssistantLinkPolicy({locale:"en"}));
  assert.equal(result.replaced,1);
  assert.doesNotMatch(result.text,/invented.test\/fake/);
});

test("descriptive model text cannot bypass the link guard through a server card", () => {
  const cards = giftProductCards(JSON.stringify({ideas:[{title:"Gift https://invented.test/title",why:"See https://invented.test/why",offers:[{productName:"Kit https://invented.test/name",url:"https://shop.test/kit"}]}]}));
  assert.doesNotMatch(cards,/invented\.test/);
  assert.match(cards,/https:\/\/shop\.test\/kit/);
});
