import { registerHooks } from "node:module";
import assert from "node:assert/strict";
import test from "node:test";

registerHooks({resolve(specifier,context,next){
  if(specifier==="node:dns/promises") return {shortCircuit:true,url:"data:text/javascript,"+encodeURIComponent(`export async function lookup(host){return [{address:globalThis.__previewDns[host]??'8.8.8.8',family:4}];}`)};
  if(specifier==="node:https") return {shortCircuit:true,url:"data:text/javascript,"+encodeURIComponent(`
    import {EventEmitter} from 'node:events';
    export function request(url,options,callback){
      const req=new EventEmitter();req.setTimeout=()=>req;req.destroy=()=>{};
      req.end=()=>{
        globalThis.__previewRequests.push({url:url.href,headers:options.headers});
        options.lookup(url.hostname,{},(err,address,family)=>{if(err)throw err;globalThis.__previewPinned.push([address,family]);});
        const fixture=globalThis.__previewResponses[url.href];
        const res=new EventEmitter();res.statusCode=fixture.status;res.headers=fixture.headers;let destroyed=false;res.destroy=()=>{destroyed=true;};
        callback(res);queueMicrotask(()=>{if(!destroyed){res.emit('data',Buffer.from(fixture.body??''));res.emit('end');}});
      };return req;
    }
  `)};
  return next(specifier,context);
}});
const {fetchPublicResource}=await import("../src/lib/gifts/productPage.server.ts");
function fixture(responses,dns={}){globalThis.__previewResponses=responses;globalThis.__previewDns=dns;globalThis.__previewRequests=[];globalThis.__previewPinned=[];}

test("a public image redirect stays bounded and pins every hop without forwarding identity",async()=>{
  fixture({"https://shop.test/old":{status:302,headers:{location:"/photo.jpg"}},"https://shop.test/photo.jpg":{status:200,headers:{"content-type":"image/jpeg"},body:"raster"}});
  const result=await fetchPublicResource("https://shop.test/old","image");
  assert.equal(result.contentType,"image/jpeg");assert.equal(globalThis.__previewRequests.length,2);
  assert.deepEqual(globalThis.__previewPinned,[["8.8.8.8",4],["8.8.8.8",4]]);
  for(const request of globalThis.__previewRequests) for(const key of ["Cookie","Authorization","Referer","X-Forwarded-For"])assert.equal(request.headers[key],undefined);
});
test("a redirect cannot reach loopback, metadata, or a hostname resolving to a private address",async()=>{
  for(const target of ["https://127.0.0.1/private","https://169.254.169.254/metadata","https://private.test/internal"]){
    fixture({"https://shop.test/old":{status:302,headers:{location:target}}},{"127.0.0.1":"127.0.0.1","169.254.169.254":"169.254.169.254","private.test":"10.0.0.1"});
    assert.equal(await fetchPublicResource("https://shop.test/old","image"),null);
    assert.equal(globalThis.__previewRequests.length,1,"the private destination is never requested");
  }
});
test("redirect chains stop after two hops and non-raster images are rejected",async()=>{
  fixture({"https://shop.test/0":{status:302,headers:{location:"/1"}},"https://shop.test/1":{status:302,headers:{location:"/2"}},"https://shop.test/2":{status:302,headers:{location:"/3"}}});
  assert.equal(await fetchPublicResource("https://shop.test/0","image"),null);assert.equal(globalThis.__previewRequests.length,3);
  fixture({"https://shop.test/picture":{status:200,headers:{"content-type":"image/svg+xml"},body:"<svg/>"}});
  assert.equal(await fetchPublicResource("https://shop.test/picture","image"),null);
});
