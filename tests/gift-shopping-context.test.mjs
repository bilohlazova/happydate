import "./server-test-loader.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { previousGiftIdeas } from "../src/lib/assistant/giftShoppingTurn.ts";
import { compactAssistantProductHistory, buildConversationHistory } from "../src/lib/assistant/chatClient.ts";
import { giftProductCards } from "../src/lib/assistant/giftProductCards.ts";
import { createAssistantChatResponse } from "../src/lib/assistant/chatServer.ts";
import { buildAssistantResponsePlan } from "../src/lib/assistant/responsePlan.ts";

const list = "1. Набір для вишивки — Для її хобі.\n2. Органайзер для ниток — Зручне зберігання.\n3. Лампа для рукоділля — Освітлення роботи.\n4. Книга з технік вишивання — Нові техніки.\n5. П'яльця — Для нового проєкту.\nМожу знайти конкретні посилання на ці варіанти.";
const prior = [{ role: "user", content: "Подарунок для мами, бюджет 500 PLN" }, { role: "assistant", content: list }];
const offers = previousGiftIdeas(prior).map((idea, i) => ({...idea,offers:[{productName:`Товар ${i+1}`, url:`https://shop.test/product-${i+1}`, imageUrl:`/api/gift-product-image?url=${"a".repeat(200)}&sig=${"b".repeat(64)}`,price:100,currency:"PLN"}]}));

test("continuing an offer retains its five ideas instead of generating replacements", () => {
  const ideas = previousGiftIdeas([...prior,{role:"assistant",content:"Знайти приклади до цього списку?"}]);
  assert.equal(ideas.length,5);
  assert.equal(ideas[0].title,"Набір для вишивки");
  assert.equal(ideas[3].title,"Книга з технік вишивання");
  assert.equal(ideas[0].estimatedPrice,null,"never invent a budget from an assistant suggestion");
});
test("a semantic tool choice can select the fourth option without switching recipient or ideas", () => {
  assert.deepEqual(previousGiftIdeas(prior,[4]).map(x=>x.title),["Книга з технік вишивання"]);
  assert.deepEqual(previousGiftIdeas(prior,[4,4,0,9]).map(x=>x.title),["Книга з технік вишивання"]);
});
test("all five choices keep their photo and direct product link in one answer", () => {
  const cards = giftProductCards(JSON.stringify({ideas:offers}),"uk");
  for(let i=1;i<=5;i++) {
    assert.match(cards,new RegExp(`Варіант ${i}\\.`));
    assert.match(cards,new RegExp(`\\]\\(https://shop.test/product-${i}\\)`));
  }
  assert.equal((cards.match(/\[!\[/g)??[]).length,5);
  assert.ok(cards.length<8000);
});
test("photo URLs never crowd the fifth choice out of the next conversation window", () => {
  const cards = giftProductCards(JSON.stringify({ideas:offers}),"uk");
  const compact = compactAssistantProductHistory(cards);
  assert.doesNotMatch(compact,/sig=|\/api\/gift-product-image/);
  const history=buildConversationHistory([{role:"assistant",content:cards,status:"complete",id:"reply"}]);
  assert.equal(previousGiftIdeas(history).length,5);
  assert.match(history[0].content,/Варіант 5/);
});
test("cards are delivered with no preliminary generic list, preserving the direct photo URL", async () => {
  const cards=giftProductCards(JSON.stringify({ideas:offers}),"uk");
  const reply=await createAssistantChatResponse({message:"Цікаво було б побачити ці речі",locale:"uk",conversation:prior,context:{}},async()=>({stream:(async function*(){})(),giftProducts:Promise.resolve(cards)}));
  assert.equal(reply.status,200);
  assert.equal(await reply.text(),cards);
});
test("general response planning preserves implicit intent instead of resetting a short reply", () => {
  const plan=buildAssistantResponsePlan({message:"Було б добре",locale:"uk",conversation:prior,context:{personResolutionStatus:"resolved",activePerson:{id:"mom",name:"Мама"},memories:[]}});
  assert.match(plan,/CONVERSATION CONTINUATION/);
  assert.match(plan,/previous offer/);
});

test("merchant photos are read from JSON-LD and reversed Open Graph attributes",async()=>{
  const {productImageFromHtml,isAvailableProductHtml}=await import("../src/lib/gifts/productPage.server.ts");
  const html='<meta content="product" property="og:type"><script type="application/ld+json">{"@graph":[{"@type":"Product","image":[{"url":"/real-photo.jpg"}]}]}</script>';
  assert.equal(isAvailableProductHtml(html),true);
  assert.equal(productImageFromHtml(html,"https://shop.test/kit"),"https://shop.test/real-photo.jpg");
});

test("an offer in ordinary prose can be continued without specific acceptance words or numbering",()=>{
  const conversation=[{role:"assistant",content:"Можу знайти набір для вишивки та органайзер для ниток."}];
  assert.deepEqual(previousGiftIdeas(conversation,[],["набір для вишивки"]).map(x=>x.title),["набір для вишивки"]);
  assert.deepEqual(previousGiftIdeas(conversation,[],["дорогий телефон"]),[],"never invent an earlier option");
});

test("a named prior choice is selected even when the user does not repeat its number",()=>{
  assert.deepEqual(previousGiftIdeas(prior,[],["органайзер для ниток"]).map(x=>x.title),["Органайзер для ниток"]);
});
