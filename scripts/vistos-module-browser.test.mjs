// Real component and CSS, synthetic records, isolated loopback traffic only.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { readFile,mkdir,writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const require=createRequire(import.meta.url);
const {chromium}=require(process.env.PLAYWRIGHT_MODULE_PATH||"playwright");
const repo=path.resolve(path.dirname(fileURLToPath(import.meta.url)),"..");
const output=process.env.VISTOS_MODULE_TEST_OUTPUT||"/tmp/vistos-module-ui-proof";
const html=`<!doctype html><html lang="cs"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<link rel="stylesheet" href="/src/vistos-module.css"><style>*{box-sizing:border-box}body{margin:0;padding:16px;background:#f5f7f3;font:16px/1.5 sans-serif}main{max-width:1280px;margin:auto}</style>
<main class="vistos-module-page"><div id="module"></div></main><script type="module">
import {vistosModuleSection,mountVistosModule} from '/src/components/VistosModule.js';
const app=document.querySelector('#module');let user={id:'synthetic-vistos-user',role:'admin',active:true};
const apiJson=async(url,options)=>{const response=await fetch(url,options),payload=await response.json();if(!response.ok)throw Object.assign(new Error('Fixture error'),{status:response.status,payload});return payload;};
function render(){app.innerHTML=vistosModuleSection();mount();}function mount(){mountVistosModule(app,{apiJson,user,navigate:go});}
function go(url){history.pushState({},'',url);render();}window.fixtureGo=go;window.fixtureUser=change=>{user={...user,...change};mount();};window.fixtureRemount=render;
document.addEventListener('click',event=>{const link=event.target.closest('a[data-link]');if(link){event.preventDefault();go(link.getAttribute('href'));}});window.addEventListener('popstate',render);render();
</script></html>`;
const server=createServer(async(request,response)=>{
  const url=new URL(request.url,"http://localhost");
  if(url.pathname.startsWith("/vistos")){response.setHeader("Content-Type","text/html");response.end(html);return;}
  const file=path.resolve(repo,"."+url.pathname);
  if(!file.startsWith(repo+"/src/")){response.writeHead(404);response.end();return;}
  try{response.setHeader("Content-Type",file.endsWith(".css")?"text/css":"text/javascript");response.end(await readFile(file));}
  catch{response.writeHead(404);response.end();}
});
await new Promise(resolve=>server.listen(0,"127.0.0.1",resolve));
const origin=`http://127.0.0.1:${server.address().port}`;
const definitions=[['Company','Firmy'],['DirectoryBranch','Provozovny'],['Contact','Kontakty'],['Contract','Smlouvy'],['ContractRow','Položky smluv'],['ServiceList','Zakázky'],['ServiceListItem','Položky zakázek'],['InvoiceIssued','Vydané faktury'],['Payment','Úhrady'],['Vehicle','Vozidla'],['AnalysesIvo','Rozbory'],['DirectoryWithBranch','Společný adresář']];
function entities(storedCount=6){return definitions.map(([entity,label],index)=>({entity,label,storedCount:index===0?storedCount:entity==='ServiceList'?2:null,sourceCount:entity==='ServiceList'?99:null,sourceCountVerified:false,source:index===0||entity==='ServiceList'?'archive':'live',completeness:index===0?'sample':'unknown',lastSyncAt:index===0?'2026-01-02T03:04:05Z':null,status:entity==='Payment'?'blocked':index===0||entity==='ServiceList'?'partial':'not_imported',readAvailable:!['Payment','ServiceList'].includes(entity),liveReadAvailable:!['Payment','ServiceList'].includes(entity),storageAvailable:true,importStatus:index===0?'partial':'not_imported',syncStatus:entity==='ServiceList'?'blocked':index===0?'enabled':'not_configured',error:entity==='Payment'?{code:'synthetic_unavailable',message:'Syntetický zdroj úhrad není dostupný'}:null}));}
const columns=[{key:'Id',label:'ID',type:'number'},{key:'Name',label:'Název',type:'string'},{key:'Amount',label:'Částka',type:'decimal'},{key:'Active',label:'Aktivní',type:'boolean'},{key:'Modified',label:'Změněno',type:'datetime'},{key:'Empty',label:'Volitelné pole',type:'string'}];
function pagePayload(url){
  const entity=url.pathname.split('/').at(-1),page=Number(url.searchParams.get('page')),pageSize=Number(url.searchParams.get('pageSize'));
  let all=Array.from({length:60},(_,index)=>({id:String(index+1),values:{Id:index+1,Name:entity==='Company'&&index===0?'Žďárská syntetická firma <img src=x onerror="alert(1)">':`${entity} syntetický záznam ${index+1}`,Amount:index===0?0:'123456789012345678.01',Active:false,Modified:'2026-01-02T03:04:05',Empty:null,Hidden:'HIDDEN_INTERNAL'}}));
  if(url.searchParams.has('id'))all=all.filter(row=>row.id===url.searchParams.get('id'));
  return {entity,status:all.length?'ready':'empty',readOnly:true,columns,rows:all.slice((page-1)*pageSize,page*pageSize),pagination:{page,pageSize,total:all.length,hasPrevious:page>1,hasNext:page*pageSize<all.length},source:{mode:url.searchParams.get('mode')||'archive',loadedAt:new Date().toISOString(),completeness:'partial',countVerified:true,orderVerified:true,filterVerified:true}};
}
let browser;
const errors=[],checks=[];
try{
  await mkdir(output,{recursive:true});
  browser=await chromium.launch({headless:true,...(process.env.PLAYWRIGHT_EXECUTABLE_PATH?{executablePath:process.env.PLAYWRIGHT_EXECUTABLE_PATH}:{})});
  for(const width of [320,375,768,1440]){
    const context=await browser.newContext({viewport:{width,height:950},serviceWorkers:'block'});
    await context.addInitScript(()=>{Storage.prototype.setItem=()=>{throw Error('Vistos must not persist source records in browser storage');};indexedDB.open=()=>{throw Error('Vistos must not open browser data stores');};});
    let failDashboard=true,failEntity=null,slowEntity=null,releaseSlow=null,stored=6;
    const calls=[],blocked=[];
    await context.route('**/*',async route=>{
      const request=route.request(),url=new URL(request.url());
      if(url.origin!==origin){blocked.push(url.origin);return route.abort();}
      if(!url.pathname.startsWith('/api/'))return route.continue();
      assert.equal(request.method(),'GET','Navigation and refresh may never perform mutations');
      calls.push(url.pathname+url.search);
      if(url.pathname==='/api/vistos/entities')return route.fulfill({json:{entities:entities(stored),readOnly:true,loadedAt:new Date().toISOString()}});
      if(url.pathname==='/api/vistos/dashboard')return route.fulfill(failDashboard?{status:503,json:{code:'synthetic_unavailable',error:'INTERNAL SECRET'}}:{json:{entities:entities(stored),readOnly:true,loadedAt:new Date().toISOString()}});
      assert.ok(url.pathname.startsWith('/api/vistos/entities/'));
      const body=pagePayload(url),failure=failEntity;
      if(url.pathname.endsWith('/'+slowEntity)){slowEntity=null;await new Promise(resolve=>{releaseSlow=resolve;});}
      try{return await route.fulfill(failure?{status:failure,json:{code:'synthetic_unavailable',error:'INTERNAL SECRET'}}:{json:body});}catch(error){if(!request.failure())throw error;}
    });
    const page=await context.newPage();page.setDefaultTimeout(10000);page.on('pageerror',error=>errors.push(error.message));
    await page.goto(origin+'/vistos');
    await page.getByRole('alert').waitFor();
    assert.equal(await page.locator('.vsm-kpis').count(),0,'Failed dashboard must not invent zero metrics');
    assert.equal((await page.locator('body').textContent()).includes('INTERNAL SECRET'),false);
    failDashboard=false;
    await page.getByRole('button',{name:'Zkusit znovu',exact:true}).click();
    await page.locator('.vsm-kpis').waitFor();
    assert.equal(await page.locator('.vsm-entity-card').count(),12);
    assert.ok((await page.locator('.vsm-kpis article').nth(1).textContent()).includes('8'));
    assert.ok((await page.locator('.vsm-kpis article').nth(1).textContent()).includes('Počet ověřen u 2 z 12'));
    assert.equal(await page.locator('.vsm-kpis article').nth(3).locator('strong').textContent(),'2');
    assert.equal((await page.locator('.vsm-bars').textContent()).includes('Neověřeno'),true);
    assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1));
    await page.screenshot({path:path.join(output,`vistos-dashboard-${width}.png`)});
    stored=9;
    await page.getByRole('button',{name:'Obnovit přehled',exact:true}).click();
    await page.waitForFunction(()=>document.querySelector('.vsm-kpis article:nth-child(2) strong')?.textContent==='11');
    await page.evaluate(()=>window.fixtureGo('/vistos?entity=ServiceList'));
    await page.locator('.vsm-table').waitFor();
    assert.equal(await page.locator('[data-vsm-mode]').inputValue(),'archive');
    assert.equal(await page.locator('[data-vsm-mode] option[value=live]').isDisabled(),true);
    assert.equal(await page.locator('[data-vsm-mode] option[value=live]').evaluate(option=>option.disabled),true,'Unavailable live reads must be natively disabled');
    const beforeBlockedMode=calls.length;
    await page.locator('[data-vsm-mode]').evaluate(select=>{select.value='live';select.dispatchEvent(new Event('change',{bubbles:true}));});
    assert.equal(await page.getByLabel('Zobrazení dat',{exact:true}).inputValue(),'archive');
    assert.equal(calls.length,beforeBlockedMode,'An unavailable mode cannot trigger navigation or provider reads');
    assert.equal(await page.getByLabel('Přesné zdrojové ID',{exact:true}).isVisible(),true,'Stored records remain readable when live reads are blocked');
    await page.evaluate(()=>window.fixtureGo('/vistos?entity=Company'));
    await page.locator('.vsm-table').waitFor();
    assert.equal(Number(new URL(calls.at(-1),origin).searchParams.get('pageSize')),width<=720?8:25);
    assert.equal(await page.locator('.vistos-module img').count(),0);
    assert.ok((await page.locator('.vsm-table').textContent()).includes('<img src=x'));
    assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1));
    const beforeFilter=calls.length;
    await page.getByLabel('Filtr aktuální stránky',{exact:true}).fill('zdarska');
    assert.equal(await page.locator('.vsm-record').count(),1);
    assert.equal(calls.length,beforeFilter);
    await page.getByLabel('Filtr aktuální stránky',{exact:true}).fill('HIDDEN_INTERNAL');
    await page.getByRole('heading',{name:'Na této stránce není shoda',exact:true}).waitFor();
    await page.getByRole('button',{name:'Vymazat filtr stránky',exact:true}).click();
    await page.getByRole('button',{name:'Detail záznamu 1',exact:true}).click();
    const detail=page.locator('.vsm-detail-row').first();
    assert.equal(await detail.getAttribute('hidden'),null);
    assert.ok((await detail.textContent()).includes('Nevyplněno'));
    assert.ok((await detail.textContent()).includes('2026-01-02T03:04:05'));
    assert.ok((await detail.textContent()).includes('Ne'));
    const beforeRemount=calls.length;
    await page.evaluate(()=>window.fixtureRemount());
    assert.equal(await page.locator('.vsm-detail-row').first().getAttribute('hidden'),null);
    assert.equal(calls.length,beforeRemount,'Unrelated render must not duplicate provider reads');
    await page.screenshot({path:path.join(output,`vistos-company-${width}.png`)});
    await page.getByLabel('Přesné zdrojové ID',{exact:true}).fill('42');
    await page.getByRole('button',{name:'Načíst ID',exact:true}).click();
    await page.locator('.vsm-table').waitFor();
    assert.equal(await page.locator('.vsm-record').count(),1);
    assert.equal(new URL(calls.at(-1),origin).searchParams.get('id'),'42');
    await page.getByLabel('Zobrazení dat',{exact:true}).selectOption('live');
    await page.locator('.vsm-table').waitFor();
    assert.equal(new URL(calls.at(-1),origin).searchParams.get('mode'),'live');
    await page.getByRole('link',{name:'Celý seznam',exact:true}).click();
    await page.locator('.vsm-table').waitFor();
    await page.getByRole('button',{name:'Další stránka',exact:true}).click();
    await page.locator('.vsm-table').waitFor();
    assert.equal(new URL(calls.at(-1),origin).searchParams.get('page'),'2');
    failEntity=503;
    await page.getByRole('button',{name:'Obnovit přehled',exact:true}).click();
    await page.getByRole('alert').waitFor();
    assert.ok((await page.getByRole('alert').textContent()).includes('dříve načtené údaje'));
    assert.equal(await page.locator('.vsm-table').count(),1,'Transient failure must label retained data stale');
    failEntity=403;
    await page.getByRole('button',{name:'Zkusit znovu',exact:true}).click();
    await page.getByRole('alert').waitFor();
    await page.waitForFunction(()=>!document.querySelector('.vsm-table'));
    failEntity=null;slowEntity='Company';
    await page.getByRole('button',{name:'Zkusit znovu',exact:true}).click();
    await page.waitForFunction(()=>document.querySelector('[data-vsm-refresh]')?.disabled);
    const waitEnd=Date.now()+5000;while(!releaseSlow){assert.ok(Date.now()<waitEnd);await new Promise(resolve=>setTimeout(resolve,10));}
    await page.evaluate(()=>window.fixtureGo('/vistos?entity=Contact'));
    await page.locator('.vsm-table').waitFor();
    releaseSlow();releaseSlow=null;
    await page.waitForLoadState('networkidle');
    assert.ok((await page.locator('.vsm-section-head h2').textContent()).includes('Kontakty'));
    assert.equal((await page.locator('.vsm-table').textContent()).includes('Žďárská'),false,'Delayed entity response must not cross navigation');
    const beforeUnavailable=calls.length;
    await page.evaluate(()=>window.fixtureGo('/vistos?entity=Payment'));
    await page.getByRole('heading',{name:'Čtení zatím není dostupné'}).waitFor();
    assert.equal(calls.slice(beforeUnavailable).some(url=>url.startsWith('/api/vistos/entities/Payment')),false);
    await page.evaluate(()=>window.fixtureGo('/vistos?entity=Contact'));
    await page.locator('.vsm-table').waitFor();
    const beforeDeny=calls.length;
    await page.evaluate(()=>window.fixtureUser({role:'kancelar',deniedModules:['vistos']}));
    await page.getByRole('alert').waitFor();
    assert.equal(await page.locator('.vsm-table').count(),0);
    assert.equal(calls.length,beforeDeny,'A denied user must never request entity data');
    assert.deepEqual(blocked,[]);
    checks.push({width,dynamicDashboard:true,unknownCounts:true,escaping:true,exactId:true,pageFilterOnly:true,serverPaging:true,sourceMode:true,staleError:true,authorizationClearsRows:true,lateResponsesIgnored:true,noStorage:true,noMutations:true});
    await context.close();
  }
  assert.deepEqual(errors,[]);
  await writeFile(path.join(output,'results.json'),JSON.stringify({synthetic:true,productionVerified:false,checks},null,2));
  console.log(JSON.stringify({synthetic:true,productionVerified:false,checks}));
}finally{await browser?.close();await new Promise(resolve=>server.close(resolve));}
