import {Ledger} from '../src/ledger.ts';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import os from 'node:os';
import {performance} from 'node:perf_hooks';
const dir=mkdtempSync(join(tmpdir(),'eventledger-bench-'));const l=new Ledger(join(dir,'bench.sqlite'));
const n=5000;const latencies:number[]=[];
try{
  l.ingest('northstar',{id:'grant',type:'credit.granted',units:n});
  const started=performance.now();
  for(let i=0;i<n;i++){const t=performance.now();l.ingest('northstar',{id:'evt-'+i,type:'credit.consumed',units:1});latencies.push(performance.now()-t);}
  const ingestMs=performance.now()-started;
  const tickStarted=performance.now();let delivered=0;
  for(;;){const r=l.tick(Date.now(),250);if(!r.length)break;delivered+=r.length;}
  const deliveryMs=performance.now()-tickStarted;
  const proofStart=performance.now();const proof=l.reconciliation('northstar');const proofMs=performance.now()-proofStart;
  latencies.sort((a,b)=>a-b);
  console.log(JSON.stringify({environment:{node:process.version,platform:process.platform,arch:process.arch,cpu:os.cpus()[0].model},syntheticEvents:n,storage:'temporary disk SQLite WAL, single process',ingestMs:+ingestMs.toFixed(1),ingestPerSecond:+(n/(ingestMs/1000)).toFixed(1),p50IngestMs:+latencies[Math.floor(n*.5)].toFixed(3),p95IngestMs:+latencies[Math.floor(n*.95)].toFixed(3),delivered,deliveryMs:+deliveryMs.toFixed(1),reconciliationMs:+proofMs.toFixed(2),healthy:proof.healthy,net:proof.net,available:proof.accounts.find(a=>a.account==='available')?.computed},null,2));
  if(!proof.healthy)process.exitCode=1;
}finally{l.close();rmSync(dir,{recursive:true,force:true});}
