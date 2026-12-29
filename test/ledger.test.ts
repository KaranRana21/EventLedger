import assert from 'node:assert/strict';
import {test} from 'node:test';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import {join} from 'node:path';
import { Worker } from 'node:worker_threads';
import { Ledger, Problem, verifySignature, sign, DEMO, type Principal } from '../src/ledger.ts';
import { app } from '../src/server.ts';
const admin:Principal={tenant:'northstar',role:'admin',actor:'test-admin'};
const orbit:Principal={tenant:'orbit',role:'admin',actor:'test-orbit'};
const viewer:Principal={...admin,role:'viewer'};
const grant=(id:string,units=1000)=>({id,type:'credit.granted',units});
const use=(id:string,units=100)=>({id,type:'credit.consumed',units});
const status=(code:number)=>(error:unknown)=>error instanceof Problem&&error.status===code;
test('atomic journals and duplicate idempotency, conflicting payload rejected',()=>{
  const l=new Ledger();l.ingest(admin.tenant,grant('g'));l.ingest(admin.tenant,use('u'));
  assert.equal(l.ingest(admin.tenant,use('u')).replayed,true);
  assert.throws(()=>l.ingest(admin.tenant,use('u',101)),status(409));
  assert.equal(l.dashboard(admin).summary?.available,900);
  const proof=l.reconciliation(admin.tenant);assert.equal(proof.healthy,true);assert.equal(proof.events,2);assert.equal(proof.net,0);
  assert.equal(l.db.prepare('SELECT COUNT(*) n FROM postings').get()?.n,4);l.close();
});
test('insufficient funds leaves no orphan journal or outbox',()=>{
  const l=new Ledger();assert.throws(()=>l.ingest(admin.tenant,use('u')),status(409));
  assert.equal(l.db.prepare('SELECT COUNT(*) n FROM outbox').get()?.n,0);
  assert.equal(l.reconciliation(admin.tenant).events,0);l.close();
});
test('tenant scope, independent id space, roles and immutable SQL audit',()=>{
  const l=new Ledger();l.ingest(admin.tenant,grant('same'));l.ingest(orbit.tenant,grant('same',300));l.ingest(admin.tenant,grant('secret'));
  assert.equal(l.dashboard(orbit).summary?.available,300);assert.equal(l.dashboard(orbit).events.length,1);
  assert(!l.csv(orbit).includes('secret'));assert.throws(()=>l.replay(viewer,'same'),status(403));assert.throws(()=>l.replay(orbit,'secret'),status(404));
  assert.throws(()=>l.db.exec("UPDATE audit SET actor='modified'"),/immutable audit/);
  assert.throws(()=>l.db.exec('DELETE FROM postings'),/immutable posting/);l.close();
});
test('signature rejects tampering, stale time, invalid tenant and invalid fields',()=>{
  const raw=JSON.stringify(grant('a'));const now=Math.floor(Date.now()/1000);const signature=sign(DEMO.northstar.secret,now,raw);
  verifySignature('northstar',String(now),signature,raw,now*1000);
  assert.throws(()=>verifySignature('northstar',String(now),signature,raw+' ',now*1000),status(401));
  assert.throws(()=>verifySignature('orbit',String(now),signature,raw,now*1000),status(401));
  assert.throws(()=>verifySignature('northstar',String(now),signature,raw,(now+301)*1000),status(401));
  const l=new Ledger();assert.throws(()=>l.ingest(admin.tenant,{...grant('a'),tenant:'orbit'}),status(422));
  assert.throws(()=>l.ingest(admin.tenant,grant('a',1.5)),status(422));l.close();
});
test('persistent failure reaches dead letter, replay preserves journal, transient recovery',()=>{
  const l=new Ledger();let now=1000;l.ingest(admin.tenant,{...grant('bad'),delivery:'fail'},'test',now);
  assert.equal(l.tick(now)[0].state,'retry');now+=2000;
  assert.equal(l.tick(now)[0].state,'retry');now+=4000;
  assert.equal(l.tick(now)[0].state,'dead');
  assert.equal(l.replay(admin,'bad',now).state,'pending');assert.equal(l.tick(now)[0].state,'delivered');
  assert.equal(l.dashboard(admin).summary?.available,1000);assert.equal(l.reconciliation(admin.tenant).events,1);
  l.ingest(admin.tenant,{...use('transient'),delivery:'transient'},'test',now);
  assert.equal(l.tick(now)[0].state,'retry');assert.equal(l.tick(now+2000)[0].state,'delivered');
  assert.equal(l.reconciliation(admin.tenant).healthy,true);l.close();
});
test('crash between downstream receipt and ack: lease expires, receipt dedups, stale worker fenced',()=>{
  const l=new Ledger();const now=1000;l.ingest(admin.tenant,grant('crash'),'test',now);
  const first=l.claim(now)!;assert.equal(l.deliver(first,now),true);
  assert.equal(l.claim(now+29_999),null);const second=l.claim(now+30_000)!;
  assert.notEqual(first.token,second.token);assert.equal(l.finish(first,true,now+30_000),'stale');
  assert.equal(l.deliver(second,now+30_000),true);assert.equal(l.finish(second,true,now+30_000),'delivered');
  assert.equal(l.db.prepare('SELECT COUNT(*) n FROM receipts').get()?.n,1);assert.equal(l.reconciliation(admin.tenant).healthy,true);l.close();
});
test('reconciliation detects corrupted cached balance and missing receipt',()=>{
  const l=new Ledger();l.ingest(admin.tenant,grant('g'));l.tick();
  l.db.exec("UPDATE balances SET amount=amount+1 WHERE tenant='northstar' AND account='available'");
  assert.equal(l.reconciliation(admin.tenant).healthy,false);
  l.db.exec("UPDATE balances SET amount=amount-1 WHERE tenant='northstar' AND account='available'; DELETE FROM receipts;");
  assert.equal(l.reconciliation(admin.tenant).missingReceipts,1);assert.equal(l.reconciliation(admin.tenant).healthy,false);l.close();
});
test('CSV neutralizes formula prefixes',()=>{
  const l=new Ledger();l.ingest(admin.tenant,{...grant('g'),note:'=HYPERLINK("https://invalid.example")'});
  assert(l.csv(admin).includes("'=HYPERLINK"));l.close();
});
test('concurrent processes cannot double-spend or duplicate journal',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'eventledger-race-'));const path=join(dir,'race.sqlite');
  const l=new Ledger(path);l.ingest(admin.tenant,grant('fund',100));l.close();
  const worker=async(id:string)=>new Promise(resolve=>{
    const w=new Worker(new URL('./race-worker.ts',import.meta.url),{workerData:{path,id}});
    w.on('message',resolve);w.on('error',e=>resolve(String(e)));
  });
  try{
    const results=await Promise.all(Array.from({length:8},(_,i)=>worker(i%2===0?'x':'y')));
    assert.equal(results.filter(x=>x==='accepted').length,1);
    assert.equal(results.filter(x=>x==='duplicate').length,3);
    assert.equal(results.filter(x=>x==='409').length,4);
    const check=new Ledger(path);assert.equal(check.dashboard(admin).summary?.available,0);assert.equal(check.reconciliation(admin.tenant).events,2);assert.equal(check.reconciliation(admin.tenant).healthy,true);check.close();
  }finally{rmSync(dir,{recursive:true,force:true});}
});
test('HTTP integration: signed webhook, dedup, tenant isolation, roles, malformed request, UI assets',async()=>{
  const l=new Ledger();const server=app(l);server.listen(0,'127.0.0.1');await once(server,'listening');
  const port=(server.address() as {port:number}).port;const base='http://127.0.0.1:'+port;
  const get=(path:string,token='demo-northstar-admin')=>fetch(base+path,{headers:{Authorization:'Bearer '+token}});
  try{
    assert.equal((await fetch(base+'/')).status,200);assert.match(await (await fetch(base+'/')).text(),/Ledger command center/);
    assert.equal((await fetch(base+'/app.js')).status,200);assert.equal((await fetch(base+'/api/dashboard')).status,401);
    const body=JSON.stringify(grant('http-g'));const ts=Math.floor(Date.now()/1000);
    const sig=sign(DEMO.northstar.secret,ts,body);
    const post=(raw:string,signature:string= sig)=>fetch(base+'/api/webhook',{method:'POST',headers:{'Content-Type':'application/json','X-Tenant':'northstar','X-Timestamp':String(ts),'X-Signature':signature},body:raw});
    assert.equal((await post(body)).status,201);assert.equal((await post(body)).status,200);assert.equal((await post(body+' ')).status,401);
    const response=await get('/api/dashboard');const dashboard=await response.json();assert.equal(dashboard.summary.available,1000);
    assert.equal((await (await get('/api/dashboard','demo-orbit-viewer')).json()).events.length,0);
    const denied=await fetch(base+'/api/simulate',{method:'POST',headers:{'Content-Type':'application/json',Authorization:'Bearer demo-northstar-viewer'},body});
    assert.equal(denied.status,403);assert.equal((await get('/api/export.csv')).status,200);
    assert.equal((await get('/api/unknown')).status,404);
    const malformed=await fetch(base+'/api/simulate',{method:'POST',headers:{'Content-Type':'application/json',Authorization:'Bearer demo-northstar-admin'},body:'{'});
    assert.equal(malformed.status,400);
  }finally{await new Promise<void>(resolve=>server.close(()=>resolve()));l.close();}
});
