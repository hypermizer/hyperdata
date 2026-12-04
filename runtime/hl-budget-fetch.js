// Installed only by supervised server entrypoints. No public proxy or browser code.
import { request as httpRequest } from 'node:http';
const env = typeof Deno !== 'undefined' ? Deno.env : typeof process !== 'undefined' ? {get:key=>process.env[key]} : {get:()=>null};
const socket = env.get('HYPERDATA_HL_SOCKET');
if (socket) {
  const upstreamFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url !== 'https://api.hyperliquid.xyz/info') return upstreamFetch(input,init);
    const request = new Request(input,init);
    if (request.method !== 'POST') throw Error('Hyperliquid info is POST only');
    const body = new Uint8Array(await request.arrayBuffer());
    // Admission can wait for a minute of IP budget. Upstream has its own 25s deadline.
    // Per-request upstream timeout signals are replaced only for this automated info path.
    return await new Promise((resolve,reject)=>{
      const out=httpRequest({socketPath:socket,path:'/info',method:'POST',headers:{'content-type':'application/json','content-length':String(body.length),'x-hyperdata-priority':env.get('HYPERDATA_HL_PRIORITY')??'normal'}},res=>{
        const chunks=[];let size=0;
        res.on('data',chunk=>{size+=chunk.length;if(size>32000000)out.destroy(Error('Info response too large'));else chunks.push(chunk);});
        res.on('end',()=>{const bytes=new Uint8Array(size);let at=0;for(const chunk of chunks){bytes.set(chunk,at);at+=chunk.length;}resolve(new Response(bytes,{status:res.statusCode??502,headers:{'content-type':'application/json'}}));});
        res.on('error',reject);
      });
      const respectAbort=env.get('HYPERDATA_HL_RESPECT_ABORT')==='true';
      const abort=()=>out.destroy(new DOMException('Info request aborted','AbortError'));
      if(respectAbort){request.signal.addEventListener('abort',abort,{once:true});out.on('close',()=>request.signal.removeEventListener('abort',abort));}
      out.setTimeout(185000,()=>out.destroy(Error('Shared info request timed out')));
      out.on('error',reject);if(respectAbort&&request.signal.aborted)abort();else out.end(body);
    });
  };
}
