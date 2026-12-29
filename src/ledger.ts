import { DatabaseSync } from 'node:sqlite';
import { createHmac, createHash, timingSafeEqual, randomUUID } from 'node:crypto';

export class Problem extends Error {
  status: number;
  constructor(status: number, message: string) { super(message); this.status = status; }
}
export type Role = 'viewer' | 'operator' | 'admin';
export type Principal = { tenant: string; role: Role; actor: string };
export type EventInput = { id: string; type: 'credit.granted' | 'credit.consumed'; units: number; note?: string; delivery?: 'ok' | 'transient' | 'fail' };
export const DEMO = {
  northstar: { secret: 'demo-northstar-webhook-secret', label: 'Northstar Labs' },
  orbit: { secret: 'demo-orbit-webhook-secret', label: 'Orbit Systems' }
} as const;
const MAX_UNIT = 1_000_000;
const MAX_BALANCE = 1_000_000_000_000;
const rank = { viewer: 0, operator: 1, admin: 2 };
export function requireRole(p: Principal, role: Role) { if (rank[p.role] < rank[role]) throw new Problem(403, 'Insufficient role'); }
export function authenticate(token: string | undefined): Principal {
  const match = /^Bearer demo-(northstar|orbit)-(viewer|operator|admin)$/.exec(token || '');
  if (!match) throw new Problem(401, 'Demo authorization required');
  return { tenant: match[1], role: match[2] as Role, actor: match[2] + '@' + match[1] };
}
export function sign(secret: string, timestamp: number, raw: string) { return createHmac('sha256', secret).update(`${timestamp}.${raw}`).digest('hex'); }
export function verifySignature(tenant: string, timestamp: string, signature: string, raw: string, now = Date.now()) {
  const config = Object.hasOwn(DEMO, tenant) ? DEMO[tenant as keyof typeof DEMO] : undefined;
  if (!config || !/^\d{10}$/.test(timestamp) || !/^[a-f\d]{64}$/.test(signature)) throw new Problem(401, 'Invalid signature');
  if (Math.abs(Math.floor(now / 1000) - Number(timestamp)) > 300) throw new Problem(401, 'Expired signature');
  const expected = Buffer.from(sign(config.secret, Number(timestamp), raw), 'hex');
  if (!timingSafeEqual(expected, Buffer.from(signature, 'hex'))) throw new Problem(401, 'Invalid signature');
}
export function parseEvent(input: unknown): EventInput {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Problem(422, 'Expected JSON object');
  const x = input as Record<string, unknown>;
  if (Object.keys(x).some(k => !['id','type','units','note','delivery'].includes(k))) throw new Problem(422, 'Unknown event field');
  if (typeof x.id !== 'string' || !/^[A-Za-z0-9._:-]{1,96}$/.test(x.id)) throw new Problem(422, 'Invalid event id');
  if (x.type !== 'credit.granted' && x.type !== 'credit.consumed') throw new Problem(422, 'Invalid event type');
  if (typeof x.units !== 'number' || !Number.isSafeInteger(x.units) || x.units < 1 || x.units > MAX_UNIT) throw new Problem(422, 'Units must be positive integer <= 1000000');
  if (x.note !== undefined && (typeof x.note !== 'string' || x.note.length > 240)) throw new Problem(422, 'Note too long');
  if (x.delivery !== undefined && !['ok','transient','fail'].includes(String(x.delivery))) throw new Problem(422, 'Invalid simulation failure mode');
  return {id:x.id,type:x.type,units:x.units,note:(x.note as string|undefined) || '',delivery:(x.delivery as EventInput['delivery']) || 'ok'};
}

const schema = `
PRAGMA foreign_keys = ON;
CREATE TABLE IF NOT EXISTS tenants (id TEXT PRIMARY KEY, label TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS events (tenant TEXT NOT NULL REFERENCES tenants(id), id TEXT NOT NULL, type TEXT NOT NULL CHECK(type IN ('credit.granted','credit.consumed')), units INTEGER NOT NULL CHECK(units>0), hash TEXT NOT NULL, note TEXT NOT NULL, mode TEXT NOT NULL, created INTEGER NOT NULL, PRIMARY KEY(tenant,id));
CREATE TABLE IF NOT EXISTS postings (tenant TEXT NOT NULL, event_id TEXT NOT NULL, account TEXT NOT NULL CHECK(account IN ('available','offset')), amount INTEGER NOT NULL CHECK(amount<>0), PRIMARY KEY(tenant,event_id,account), FOREIGN KEY(tenant,event_id) REFERENCES events(tenant,id));
CREATE TABLE IF NOT EXISTS balances (tenant TEXT NOT NULL REFERENCES tenants(id), account TEXT NOT NULL CHECK(account IN ('available','offset')), amount INTEGER NOT NULL, PRIMARY KEY(tenant,account), CHECK(account <> 'available' OR amount >= 0));
CREATE TABLE IF NOT EXISTS outbox (tenant TEXT NOT NULL, event_id TEXT NOT NULL, state TEXT NOT NULL CHECK(state IN ('pending','leased','retry','dead','delivered')), attempts INTEGER NOT NULL DEFAULT 0, next_at INTEGER NOT NULL, lease_until INTEGER, lease_token TEXT, last_error TEXT, mode TEXT NOT NULL, PRIMARY KEY(tenant,event_id), FOREIGN KEY(tenant,event_id) REFERENCES events(tenant,id));
CREATE INDEX IF NOT EXISTS outbox_due ON outbox(state,next_at,lease_until);
CREATE TABLE IF NOT EXISTS receipts (tenant TEXT NOT NULL, event_id TEXT NOT NULL, received INTEGER NOT NULL, PRIMARY KEY(tenant,event_id), FOREIGN KEY(tenant,event_id) REFERENCES events(tenant,id));
CREATE TABLE IF NOT EXISTS audit (seq INTEGER PRIMARY KEY AUTOINCREMENT, tenant TEXT NOT NULL REFERENCES tenants(id), action TEXT NOT NULL, event_id TEXT NOT NULL, actor TEXT NOT NULL, detail TEXT NOT NULL, created INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS audit_tenant ON audit(tenant,seq DESC);
CREATE TRIGGER IF NOT EXISTS postings_no_update BEFORE UPDATE ON postings BEGIN SELECT RAISE(ABORT,'immutable posting'); END;
CREATE TRIGGER IF NOT EXISTS postings_no_delete BEFORE DELETE ON postings BEGIN SELECT RAISE(ABORT,'immutable posting'); END;
CREATE TRIGGER IF NOT EXISTS events_no_update BEFORE UPDATE ON events BEGIN SELECT RAISE(ABORT,'immutable event'); END;
CREATE TRIGGER IF NOT EXISTS events_no_delete BEFORE DELETE ON events BEGIN SELECT RAISE(ABORT,'immutable event'); END;
CREATE TRIGGER IF NOT EXISTS audit_no_update BEFORE UPDATE ON audit BEGIN SELECT RAISE(ABORT,'immutable audit'); END;
CREATE TRIGGER IF NOT EXISTS audit_no_delete BEFORE DELETE ON audit BEGIN SELECT RAISE(ABORT,'immutable audit'); END;
`;
export class Ledger {
  db: DatabaseSync;
  constructor(path = ':memory:') {
    this.db = new DatabaseSync(path); this.db.exec('PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL;'); this.db.exec(schema);
    for (const [id, config] of Object.entries(DEMO)) {
      this.db.prepare('INSERT OR IGNORE INTO tenants VALUES (?,?)').run(id,config.label);
      for (const account of ['available','offset']) this.db.prepare('INSERT OR IGNORE INTO balances VALUES (?,?,0)').run(id,account);
    }
  }
  transact<T>(fn:()=>T): T { this.db.exec('BEGIN IMMEDIATE'); try {const result=fn(); this.db.exec('COMMIT'); return result;} catch(e) {this.db.exec('ROLLBACK'); throw e;} }
  audit(tenant:string, action:string, eventId:string, actor:string, detail:string, now:number) {this.db.prepare('INSERT INTO audit(tenant,action,event_id,actor,detail,created) VALUES (?,?,?,?,?,?)').run(tenant,action,eventId,actor,detail,now);}
  ingest(tenant:string, input:unknown, actor='webhook', now=Date.now()) {
    const e = parseEvent(input); const hash=createHash('sha256').update(JSON.stringify(e)).digest('hex');
    return this.transact(()=>{
      const existing=this.db.prepare('SELECT hash FROM events WHERE tenant=? AND id=?').get(tenant,e.id);
      if(existing){ if(existing.hash!==hash) throw new Problem(409,'Event id already exists with different payload'); return {id:e.id,replayed:true}; }
      const balance=Number(this.db.prepare("SELECT amount FROM balances WHERE tenant=? AND account='available'").get(tenant)?.amount);
      if(!Number.isFinite(balance)) throw new Problem(404,'Tenant not found');
      const delta=e.type==='credit.granted'?e.units:-e.units;
      if(balance+delta<0) throw new Problem(409,'Insufficient available credits');
      if(balance+delta>MAX_BALANCE) throw new Problem(409,'Balance limit reached');
      this.db.prepare('INSERT INTO events VALUES (?,?,?,?,?,?,?,?)').run(tenant,e.id,e.type,e.units,hash,e.note||'',e.delivery||'ok',now);
      for(const [account, amount] of [['available',delta],['offset',-delta]] as const){
        this.db.prepare('INSERT INTO postings VALUES (?,?,?,?)').run(tenant,e.id,account,amount);
        this.db.prepare('UPDATE balances SET amount=amount+? WHERE tenant=? AND account=?').run(amount,tenant,account);
      }
      this.db.prepare("INSERT INTO outbox(tenant,event_id,state,next_at,mode) VALUES (?,?,'pending',?,?)").run(tenant,e.id,now,e.delivery||'ok');
      this.audit(tenant,'event.accepted',e.id,actor,`${e.type}:${e.units}`,now);
      return {id:e.id,replayed:false};
    });
  }
  claim(now=Date.now(),tenant?:string) {
    return this.transact(()=>{
      const row=this.db.prepare(`SELECT tenant,event_id,attempts,mode FROM outbox WHERE ((state IN ('pending','retry') AND next_at<=?) OR (state='leased' AND lease_until<=?)) ${tenant?'AND tenant=?':''} ORDER BY next_at,event_id LIMIT 1`).get(...(tenant?[now,now,tenant]:[now,now]));
      if(!row) return null;
      const token=randomUUID(); this.db.prepare("UPDATE outbox SET state='leased',attempts=attempts+1,lease_until=?,lease_token=? WHERE tenant=? AND event_id=?").run(now+30_000,token,row.tenant!,row.event_id!);
      return {tenant:String(row.tenant),eventId:String(row.event_id),attempts:Number(row.attempts)+1,mode:String(row.mode),token};
    });
  }
  deliver(job: NonNullable<ReturnType<Ledger['claim']>>,now=Date.now()) {
    // Separate transaction emulates independent receiver: duplicate send after crash returns same receipt.
    if(this.db.prepare('SELECT 1 FROM receipts WHERE tenant=? AND event_id=?').get(job.tenant,job.eventId)) return true;
    if(job.mode==='fail' || (job.mode==='transient' && job.attempts<2)) return false;
    this.db.prepare('INSERT OR IGNORE INTO receipts VALUES (?,?,?)').run(job.tenant,job.eventId,now); return true;
  }
  finish(job:NonNullable<ReturnType<Ledger['claim']>>,ok:boolean,now=Date.now()) {
    return this.transact(()=>{
      const state=ok?'delivered':job.attempts>=3?'dead':'retry';
      const error=ok?null:'Synthetic receiver unavailable';
      const changes=this.db.prepare('UPDATE outbox SET state=?,next_at=?,lease_until=NULL,lease_token=NULL,last_error=? WHERE tenant=? AND event_id=? AND state=\'leased\' AND lease_token=?').run(state,now+1000*2**job.attempts,error,job.tenant,job.eventId,job.token).changes;
      if(changes) this.audit(job.tenant,'delivery.'+state,job.eventId,'worker',ok?'Receipt confirmed':error!,now);
      return changes?state:'stale';
    });
  }
  tick(now=Date.now(),limit=50,tenant?:string) {const results=[]; for(let i=0;i<limit;i++){const j=this.claim(now,tenant); if(!j) break; results.push({id:j.eventId,state:this.finish(j,this.deliver(j,now),now)});}return results;}
  replay(p:Principal,id:string,now=Date.now()) {requireRole(p,'admin'); return this.transact(()=>{
    const changes=this.db.prepare("UPDATE outbox SET state='pending',attempts=0,next_at=?,lease_until=NULL,lease_token=NULL,last_error=NULL,mode='ok' WHERE tenant=? AND event_id=? AND state='dead'").run(now,p.tenant,id).changes;
    if(!changes) throw new Problem(404,'No dead letter for this tenant'); this.audit(p.tenant,'delivery.replayed',id,p.actor,'Synthetic receiver recovered; requeued',now); return {id,state:'pending'};
  });}
  reconciliation(tenant:string) {
    const counts=this.db.prepare(`SELECT COUNT(*) AS total FROM events WHERE tenant=?`).get(tenant);
    const imbalance=this.db.prepare(`SELECT COUNT(*) AS bad FROM events e LEFT JOIN (SELECT tenant,event_id,COUNT(*) AS n,SUM(amount) AS net,SUM(CASE WHEN account='available' THEN amount ELSE 0 END) AS available FROM postings WHERE tenant=? GROUP BY tenant,event_id) p ON p.tenant=e.tenant AND p.event_id=e.id WHERE e.tenant=? AND (COALESCE(p.n,0)<>2 OR COALESCE(p.net,1)<>0 OR p.available<>CASE WHEN e.type='credit.granted' THEN e.units ELSE -e.units END)`).get(tenant,tenant);
    const accounts=this.db.prepare('SELECT b.account,b.amount AS cached,COALESCE((SELECT SUM(p.amount) FROM postings p WHERE p.tenant=b.tenant AND p.account=b.account),0) AS computed FROM balances b WHERE b.tenant=? ORDER BY account').all(tenant);
    const missing=this.db.prepare("SELECT COUNT(*) AS n FROM events e LEFT JOIN outbox o ON e.tenant=o.tenant AND e.id=o.event_id WHERE e.tenant=? AND o.event_id IS NULL").get(tenant);
    const missingReceipts=this.db.prepare("SELECT COUNT(*) AS n FROM outbox o LEFT JOIN receipts r ON o.tenant=r.tenant AND o.event_id=r.event_id WHERE o.tenant=? AND o.state='delivered' AND r.event_id IS NULL").get(tenant);
    const net=accounts.reduce((sum,r)=>sum+Number(r.computed),0);
    const healthy=accounts.length===2 && Number(imbalance?.bad)===0 && Number(missing?.n)===0 && Number(missingReceipts?.n)===0 && net===0 && accounts.every(a=>a.cached===a.computed);
    return {healthy,events:Number(counts?.total),imbalanced:Number(imbalance?.bad),missingOutbox:Number(missing?.n),missingReceipts:Number(missingReceipts?.n),net,accounts};
  }
  dashboard(p:Principal) {
    const tenant=p.tenant;
    const summary=this.db.prepare("SELECT (SELECT amount FROM balances WHERE tenant=? AND account='available') AS available, COALESCE(SUM(CASE WHEN type='credit.granted' THEN units ELSE 0 END),0) AS grants, COALESCE(SUM(CASE WHEN type='credit.consumed' THEN units ELSE 0 END),0) AS consumed, COUNT(*) AS events FROM events WHERE tenant=?").get(tenant,tenant);
    const queue=this.db.prepare('SELECT state,COUNT(*) AS count FROM outbox WHERE tenant=? GROUP BY state').all(tenant);
    const events=this.db.prepare('SELECT e.id,e.type,e.units,e.note,e.created,o.state,o.attempts,o.last_error FROM events e JOIN outbox o ON e.tenant=o.tenant AND e.id=o.event_id WHERE e.tenant=? ORDER BY e.created DESC,e.id LIMIT 100').all(tenant);
    const audit=this.db.prepare('SELECT seq,action,event_id,actor,detail,created FROM audit WHERE tenant=? ORDER BY seq DESC LIMIT 100').all(tenant);
    return {principal:p,label:DEMO[tenant as keyof typeof DEMO].label,summary,queue,events,audit,reconciliation:this.reconciliation(tenant)};
  }
  csv(p:Principal){const rows=this.db.prepare('SELECT id,type,units,note,created FROM events WHERE tenant=? ORDER BY created,id').all(p.tenant); const escape=(x:unknown)=>{let s=String(x); if(/^[=+\-@\t\r]/.test(s)) s="'"+s; return '"'+s.replaceAll('"','""')+'"';}; return ['id,type,units,note,created',...rows.map(r=>[r.id,r.type,r.units,r.note,r.created].map(escape).join(','))].join('\n')+'\n';}
  seed(){for(const tenant of Object.keys(DEMO)){this.ingest(tenant,{id:`seed-${tenant}-grant`,type:'credit.granted',units:5000,note:'Synthetic allocation'},'seed'); this.ingest(tenant,{id:`seed-${tenant}-consume`,type:'credit.consumed',units:240,note:'Synthetic API usage'},'seed');} this.tick(Date.now());}
  close(){this.db.close();}
}
