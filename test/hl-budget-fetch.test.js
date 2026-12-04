import test from 'node:test';import assert from 'node:assert/strict';import {createServer} from 'node:http';import {mkdtemp,rm} from 'node:fs/promises';import {tmpdir} from 'node:os';import {join} from 'node:path';
test('private info relay preserves interactive cancellation and permits background admission waits',async()=>{
 const directory=await mkdtemp(join(tmpdir(),'hyperdata-relay-test-')),socket=join(directory,'gate.sock'),original=globalThis.fetch;
 const server=createServer((req,res)=>{assert.equal(req.url,'/info');req.resume();setTimeout(()=>{res.writeHead(200,{'content-type':'application/json'});res.end('{"ok":true}');},80);});
 await new Promise(resolve=>server.listen(socket,resolve));
 process.env.HYPERDATA_HL_SOCKET=socket;
 try{
  await import('../runtime/hl-budget-fetch.js');
  process.env.HYPERDATA_HL_RESPECT_ABORT='true';
  await assert.rejects(fetch('https://api.hyperliquid.xyz/info',{method:'POST',body:'{"type":"perpDexs"}',signal:AbortSignal.timeout(15)}),{name:'AbortError'});
  process.env.HYPERDATA_HL_RESPECT_ABORT='false';
  const r=await fetch('https://api.hyperliquid.xyz/info',{method:'POST',body:'{"type":"perpDexs"}',signal:AbortSignal.timeout(15)});assert.deepEqual(await r.json(),{ok:true});
 }finally{globalThis.fetch=original;delete process.env.HYPERDATA_HL_SOCKET;delete process.env.HYPERDATA_HL_RESPECT_ABORT;await new Promise(resolve=>server.close(resolve));await rm(directory,{recursive:true,force:true});}
});
