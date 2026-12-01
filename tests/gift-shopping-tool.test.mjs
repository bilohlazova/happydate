import "./server-test-loader.mjs";
import { registerHooks } from "node:module";
import assert from "node:assert/strict";
import test from "node:test";
import { MemoryAiBudget } from "../src/lib/assistant/aiBudget.ts";
import { withAiExecutionScope } from "../src/lib/assistant/aiExecution.server.ts";

registerHooks({resolve(specifier,context,next){
  if(/giftIntelligenceRepository\.server(?:\.ts)?$/.test(specifier)) return {shortCircuit:true,url:"data:text/javascript,"+encodeURIComponent(`
    export async function findOwnedGiftPerson(userId,personId){return userId==='owner'&&personId==='mom'?{id:'mom',userId:'owner',name:'PrivateName',relationKey:'parent'}:null;}
    export async function loadGiftIntelligenceSource(){throw Error('continuation must not generate a fresh list');}
    export async function saveGiftIdeas(){throw Error('must not save a new set of ideas');}
  `)};
  if(/productPage\.server(?:\.ts)?$/.test(specifier)) return {shortCircuit:true,url:"data:text/javascript,"+encodeURIComponent(`export async function inspectProductPage(url){return {url,image:url.endsWith('-a')?null:'https://cdn.shop.test/photo.jpg'};}`)};
  return next(specifier,context);
}});
process.env.NEXT_PUBLIC_SUPABASE_URL="https://synthetic-project.supabase.invalid";
process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY="sb_publishable_synthetic";
const {runSuggestGiftsTool}=await import("../src/lib/assistant/giftTool.server.ts");
const requestedIdeas=Array.from({length:5},(_,i)=>({title:`Embroidery kit ${i+1}`,why:"PrivateName and private personal note",category:"hobby",confidence:"medium",estimatedPrice:null,currency:null,personalizationSignals:[],cautions:[]}));

test("continuing five ideas performs exactly one public product-search call, with no re-ideation or personal payload",async()=>{
  const oldFetch=globalThis.fetch;
  const env={OPENAI_API_KEY:process.env.OPENAI_API_KEY,GIFT_PRODUCT_SEARCH:process.env.GIFT_PRODUCT_SEARCH,HAPPY_LEARNING_TOKEN_SECRET:process.env.HAPPY_LEARNING_TOKEN_SECRET};
  process.env.OPENAI_API_KEY="synthetic-test-key";process.env.GIFT_PRODUCT_SEARCH="1";process.env.HAPPY_LEARNING_TOKEN_SECRET="synthetic-signing-secret";
  let calls=0;
  globalThis.fetch=async(input,init)=>{
    calls++;
    const request=input instanceof Request?input:new Request(input,init);
    assert.equal(new URL(request.url).hostname,"api.openai.com");
    const body=await request.json();
    assert.equal(body.tools[0].type,"web_search");
    assert.equal(body.store,false);
    assert.doesNotMatch(JSON.stringify(body),/PrivateName|personal note|owner/);
    const payload=JSON.parse(body.input);assert.equal(payload.ideas.length,5);
    const offers=payload.ideas.flatMap((idea,i)=>["a","b"].map(suffix=>({ideaTitle:idea.ref,productName:`Product ${i+1}`,merchant:"Shop",url:`https://shop.test/kit-${i+1}-${suffix}`,price:100,currency:"PLN"})));
    return Response.json({id:"resp",object:"response",status:"completed",created_at:0,model:"gpt-4.1-mini",output:[{type:"web_search_call",id:"ws",status:"completed",action:{type:"search",sources:offers.map(x=>({type:"url",url:x.url}))}},{type:"message",id:"msg",role:"assistant",status:"completed",content:[{type:"output_text",text:JSON.stringify({offers}),annotations:[]}]}],usage:{input_tokens:100,output_tokens:100,total_tokens:200}});
  };
  try{
    const result=await withAiExecutionScope({kind:"authenticated",key:"synthetic-owner"},()=>runSuggestGiftsTool({userId:"owner",personId:"mom",locale:"uk",args:{budget_amount:500,budget_currency:"PLN"},requestedIdeas}),{budget:new MemoryAiBudget(100),limiter:{check:async()=>({allowed:true,remaining:10,resetAt:Date.now()+60000})}});
    const parsed=JSON.parse(result);
    assert.equal(calls,1);
    assert.equal(parsed.ideas.length,5);
    for(const idea of parsed.ideas){assert.equal(idea.offers.length,1);assert.match(idea.offers[0].imageUrl,/^\/api\/gift-product-image\?/);assert.match(idea.offers[0].url,/-b$/,"prefer a matching candidate with a real photo");}
    const unresolved=JSON.parse(await runSuggestGiftsTool({userId:"owner",personId:"mom",locale:"uk",args:{},requestedIdeas:[]}));
    assert.equal(unresolved.error,"previous_selection_unavailable");assert.equal(calls,1,"a missing old choice must not become a fresh list");
    const rejected=JSON.parse(await runSuggestGiftsTool({userId:"foreign",personId:"mom",locale:"uk",args:{},requestedIdeas}));
    assert.equal(rejected.error,"person_not_available");assert.equal(calls,1,"foreign person cannot trigger a search");
  }finally{
    globalThis.fetch=oldFetch;
    for(const [key,value]of Object.entries(env)){if(value===undefined)delete process.env[key];else process.env[key]=value;}
  }
});
