import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Ledger, Problem, authenticate, requireRole, sign, verifySignature, DEMO } from './ledger.ts';
const pub = fileURLToPath(new URL('../public/',import.meta.url));
function send(res:ServerResponse,status:number,data:unknown,content='application/json; charset=utf-8') {
  res.writeHead(status,{'Content-Type':content,'Cache-Control':'no-store','X-Content-Type-Options':'nosniff','Referrer-Policy':'no-referrer','X-Frame-Options':'DENY','Content-Security-Policy':"default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'"});
  res.end(content.startsWith('application/json')?JSON.stringify(data):data as string);
}
async function raw(req:IncomingMessage) {
  if(!String(req.headers['content-type']).startsWith('application/json')) throw new Problem(415,'Expected application/json');
  let size=0; const chunks:Buffer[]=[];
  for await(const chunk of req){size+=chunk.length;if(size>16384)throw new Problem(413,'Request too large');chunks.push(chunk);}
  return Buffer.concat(chunks).toString('utf8');
}
function json(s:string) {try{return JSON.parse(s);}catch{throw new Problem(400,'Malformed JSON');}}
function header(req:IncomingMessage,key:string){return typeof req.headers[key]==='string'?req.headers[key]:'';}
export function app(ledger:Ledger) {
  return createServer(async(req,res)=>{
    try{
      const {pathname}=new URL(req.url||'/','http://localhost');
      const method=req.method;
      if(method==='GET' && ['/', '/app.js','/style.css'].includes(pathname)) {
        const files:Record<string,[string,string]>={'/':['index.html','text/html; charset=utf-8'],'/app.js':['app.js','text/javascript; charset=utf-8'],'/style.css':['style.css','text/css; charset=utf-8']};
        const [file,type]=files[pathname];return send(res,200,await readFile(join(pub,file),'utf8'),type);
      }
      if(method==='GET' && pathname==='/health') return send(res,200,{status:'ok',mode:'loopback synthetic demo'});
      if(method==='POST' && pathname==='/api/webhook'){
        const body=await raw(req),tenant=header(req,'x-tenant'),ts=header(req,'x-timestamp'),signature=header(req,'x-signature');
        verifySignature(tenant,ts,signature,body);
        const result=ledger.ingest(tenant,json(body));return send(res,result.replayed?200:201,result);
      }
      const p=authenticate(req.headers.authorization);
      if(method==='GET' && pathname==='/api/dashboard')return send(res,200,ledger.dashboard(p));
      if(method==='GET' && pathname==='/api/reconcile')return send(res,200,ledger.reconciliation(p.tenant));
      if(method==='GET' && pathname==='/api/export.csv'){
        res.setHeader('Content-Disposition','attachment; filename=eventledger.csv');return send(res,200,ledger.csv(p),'text/csv; charset=utf-8');
      }
      if(method==='POST' && pathname==='/api/simulate'){
        requireRole(p,'operator');const body=await raw(req);const now=Math.floor(Date.now()/1000);
        const secret=DEMO[p.tenant as keyof typeof DEMO].secret;
        verifySignature(p.tenant,String(now),sign(secret,now,body),body);
        const result=ledger.ingest(p.tenant,json(body),p.actor);return send(res,result.replayed?200:201,result);
      }
      if(method==='POST' && pathname==='/api/worker/tick'){
        requireRole(p,'operator');return send(res,200,{results:ledger.tick(Date.now(),50,p.tenant)});
      }
      const replay=/^\/api\/outbox\/([A-Za-z0-9._:-]{1,96})\/replay$/.exec(pathname);
      if(method==='POST'&&replay)return send(res,200,ledger.replay(p,replay[1]));
      throw new Problem(404,'Route not found');
    }catch(error){const problem=error instanceof Problem?error:new Problem(500,'Internal server error');if(problem.status===500)console.error(error);if(!res.writableEnded)send(res,problem.status,{error:problem.message});}
  });
}
const invoked=process.argv[1] && fileURLToPath(import.meta.url)===process.argv[1];
if(invoked){
  const ledger=new Ledger(process.env.LEDGER_DB||'eventledger.sqlite');ledger.seed();
  const server=app(ledger);server.listen(Number(process.env.PORT||4317),'127.0.0.1',()=>console.log('EventLedger demo: http://127.0.0.1:'+ (process.env.PORT||4317)));
  const worker=setInterval(()=>{try{ledger.tick();}catch(e){console.error('Worker error:',e);}},1000);worker.unref();
  process.on('SIGTERM',()=>{clearInterval(worker);server.close(()=>{ledger.close();process.exit(0);});});
  process.on('SIGINT',()=>{clearInterval(worker);server.close(()=>{ledger.close();process.exit(0);});});
}
