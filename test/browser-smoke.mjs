// Optional acceptance test. Run where Playwright and Chromium are available.
// Uses a temporary database, no cloud or external browser.
import {createRequire} from 'node:module';
const {chromium}=createRequire(import.meta.url)('playwright');
import { Ledger } from '../src/ledger.ts';
import { app } from '../src/server.ts';
import { once } from 'node:events';
import assert from 'node:assert/strict';
const l=new Ledger();l.seed();const server=app(l);server.listen(0,'127.0.0.1');await once(server,'listening');
const browser=await chromium.launch({...(process.env.CHROMIUM_PATH ? {executablePath:process.env.CHROMIUM_PATH} : {}),headless:true,args:['--no-sandbox']});
try {
  const page=await browser.newPage({viewport:{width:1440,height:900}});
  const errors=[];page.on('pageerror',e=>errors.push(e.message));page.on('console',m=>{if(m.type()==='error'&&!m.text().includes('Failed to load resource'))errors.push(m.text());});
  await page.goto('http://127.0.0.1:'+server.address().port);
  await page.waitForFunction(()=>document.getElementById('available').textContent==='4,760');
  await page.locator('#eventId').fill('browser-credit-spend');
  await page.locator('#submit').click();
  await page.waitForFunction(()=>document.getElementById('available').textContent==='4,710');
  await page.locator('#submit').click();
  await page.waitForFunction(()=>document.getElementById('status').textContent.includes('Duplicate'));
  assert.equal(await page.locator('#available').innerText(),'4,710');
  await page.locator('#tenant').selectOption('orbit');
  await page.waitForFunction(()=>document.getElementById('available').textContent==='4,760');
  assert.equal(await page.getByText('browser-credit-spend',{exact:true}).count(),0);
  await page.locator('#role').selectOption('viewer');
  await page.waitForFunction(()=>document.getElementById('submit').disabled);
  await page.locator('#tenant').selectOption('northstar');
  await page.locator('#role').selectOption('admin');
  await page.waitForFunction(()=>document.getElementById('available').textContent==='4,710');
  const now=Date.now();
  l.ingest('northstar',{id:'dead-letter-demo',type:'credit.consumed',units:5,delivery:'fail'},'test',now);
  l.tick(now);l.tick(now+2000);l.tick(now+6000);
  await page.locator('#refresh').click();
  await page.locator('#filter').selectOption('dead');
  await page.getByRole('button',{name:'Replay'}).click();
  await page.waitForFunction(()=>document.getElementById('status').textContent.includes('requeued'));
  assert.equal(l.reconciliation('northstar').healthy,true);
  await page.locator('#filter').selectOption('all');
  for(const width of [1440,1024,768,390,320]){
    await page.setViewportSize({width,height:900});
    assert(await page.evaluate(()=>document.documentElement.scrollWidth<=window.innerWidth), 'Horizontal overflow at '+width);
  }
  assert.deepEqual(errors,[]);
  console.log('Browser smoke: grant/consume UI, duplicate, tenant isolation, viewer read-only, dead-letter replay, reconciliation, responsive widths 1440, 1024, 768, 390, 320; no JS errors.');
}finally{await browser.close();await new Promise(resolve=>server.close(resolve));l.close();}
