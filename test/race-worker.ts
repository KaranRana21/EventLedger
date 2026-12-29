import {parentPort,workerData} from 'node:worker_threads';
import {Ledger,Problem} from '../src/ledger.ts';
const l=new Ledger(workerData.path);
try{const result=l.ingest('northstar',{id:workerData.id,type:'credit.consumed',units:100});parentPort!.postMessage(result.replayed?'duplicate':'accepted');}
catch(e){parentPort!.postMessage(e instanceof Problem?String(e.status):String(e));}
finally{l.close();}
