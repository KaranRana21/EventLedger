const $=id=>document.getElementById(id);
const fmt=n=>Number(n).toLocaleString('en-US');
let state=null,serial=0;
const token=()=>`Bearer demo-${$('tenant').value}-${$('role').value}`;
async function api(path,options={}){
  const res=await fetch(path,{...options,headers:{Authorization:token(),...(options.body?{'Content-Type':'application/json'}:{}),...options.headers}});
  const data=await res.json();
  if(!res.ok)throw Error(data.error||'Request failed');
  return data;
}
const el=(tag,text,cls)=>{const n=document.createElement(tag);if(text!==undefined)n.textContent=text;if(cls)n.className=cls;return n;};
const notice=(msg,error=false)=>{$('status').textContent=msg;$('status').className=error?'error':'';};
const canOperate=()=> $('role').value!=='viewer';
const canAdmin=()=> $('role').value==='admin';
function render(){
  if(!state)return;
  const {summary,queue,events,audit,reconciliation}=state;
  $('available').textContent=fmt(summary.available);$('volume').textContent=fmt(summary.grants)+' / '+fmt(summary.consumed);$('eventCount').textContent=fmt(summary.events);
  $('health').textContent=reconciliation.healthy?'Balanced':'Mismatch';$('health').className=reconciliation.healthy?'positive':'bad';$('healthText').textContent=reconciliation.healthy?'All invariants satisfied':'Investigate reconciliation';
  $('queue').replaceChildren(...['pending','leased','retry','dead','delivered'].map(name=>{
    const count=queue.find(q=>q.state===name)?.count||0;
    const row=el('div',undefined,'queue-row');
    // progress element avoids inline styles under CSP.
    const progress=el('progress');progress.max=Math.max(1,summary.events);progress.value=count;progress.className=name;progress.setAttribute('aria-label',name);
    row.append(el('span',name),progress,el('strong',fmt(count)));return row;
  }));
  $('proof').replaceChildren(...reconciliation.accounts.map(a=>{const r=el('div',undefined,'proofrow');r.append(el('span',a.account),el('strong',fmt(a.computed)));return r;}));
  $('invariant').textContent=`Net balance = ${fmt(reconciliation.net)} · ${reconciliation.imbalanced} imbalanced journals · ${reconciliation.missingOutbox} missing deliveries · ${reconciliation.missingReceipts} missing receipts`;
  $('invariant').className='invariant'+(reconciliation.healthy?'':' bad');
  const filtered=events.filter(e=>$('filter').value==='all'||e.state===$('filter').value);$('eventLabel').textContent=filtered.length+' shown';
  $('eventRows').replaceChildren(...filtered.map(e=>{
    const tr=el('tr'),desc=el('td'),unit=el('td', (e.type==='credit.granted'?'+':'−')+fmt(e.units),e.type==='credit.granted'?'positive':'negative'),delivery=el('td'),action=el('td');
    desc.append(el('strong',e.id),el('small',e.type+(e.note?' · '+e.note:'')),el('small',new Date(e.created).toLocaleString()));
    delivery.append(el('span',e.state,'pill '+e.state));if(e.last_error)delivery.append(el('small',e.last_error));
    if(e.state==='dead'){const button=el('button','Replay','secondary replay');button.disabled=!canAdmin();button.addEventListener('click',async()=>{try{await api('/api/outbox/'+encodeURIComponent(e.id)+'/replay',{method:'POST'});notice('Dead letter requeued without duplicating ledger entries.');await refresh();}catch(err){notice(err.message,true);}});action.append(button);}else action.textContent='—';
    tr.append(desc,unit,delivery,el('td',String(e.attempts)),action);return tr;
  }));
  if(filtered.length===0){const tr=el('tr'),td=el('td','No events match this filter.');td.colSpan=5;tr.append(td);$('eventRows').append(tr);}
  $('auditRows').replaceChildren(...audit.map(a=>{const row=el('div',undefined,'audit-row'),body=el('div');body.append(el('b',a.action+' · '+a.event_id),el('br'),el('span',a.actor+' · '+a.detail));row.append(el('span',undefined,'audit-dot'),body,el('time',new Date(a.created).toLocaleString()));return row;}));
  $('submit').disabled=!canOperate();$('tick').disabled=!canOperate();
}
async function refresh(){const request=++serial;try{const result=await api('/api/dashboard');if(request===serial){state=result;render();}}catch(err){if(request===serial)notice(err.message,true);}}
function newId(){$('eventId').value='evt-'+crypto.randomUUID().slice(0,12)}
newId();$('newId').addEventListener('click',newId);
$('tenant').addEventListener('change',()=>{state=null;serial++;$('eventRows').replaceChildren();$('auditRows').replaceChildren();$('queue').replaceChildren();$('proof').replaceChildren();['available','volume','eventCount','health','invariant'].forEach(id=>$(id).textContent='—');notice('');newId();refresh();});
$('role').addEventListener('change',()=>{notice('');refresh();});$('filter').addEventListener('change',render);$('refresh').addEventListener('click',refresh);
$('simulate').addEventListener('submit',async e=>{e.preventDefault();try{const result=await api('/api/simulate',{method:'POST',body:JSON.stringify({id:$('eventId').value,type:$('type').value,units:Number($('units').value),note:$('note').value,delivery:$('delivery').value})});notice(result.replayed?'Duplicate acknowledged: balance unchanged.':'Accepted: journal and outbox committed atomically.');await refresh();}catch(err){notice(err.message,true);}});
$('tick').addEventListener('click',async()=>{try{const data=await api('/api/worker/tick',{method:'POST'});notice(data.results.length+' due deliveries processed.');refresh();}catch(err){notice(err.message,true);}});
$('export').addEventListener('click',async()=>{try{const res=await fetch('/api/export.csv',{headers:{Authorization:token()}});if(!res.ok)throw Error('Export failed');const url=URL.createObjectURL(await res.blob());const a=el('a');a.href=url;a.download='eventledger.csv';a.click();setTimeout(()=>URL.revokeObjectURL(url),1000);}catch(err){notice(err.message,true);}});
refresh();setInterval(refresh,2500);
