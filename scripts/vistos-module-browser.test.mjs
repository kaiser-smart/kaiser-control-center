// Real component and CSS, synthetic records, isolated loopback traffic only.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { readFile,mkdir,writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { SmartIcon } from "../src/components/icons/SmartIcon.js";

const require=createRequire(import.meta.url);
const {chromium}=require(process.env.PLAYWRIGHT_MODULE_PATH||"playwright");
const repo=path.resolve(path.dirname(fileURLToPath(import.meta.url)),"..");
const output=process.env.VISTOS_MODULE_TEST_OUTPUT||"/tmp/vistos-module-ui-proof";
const stylePaths=[...(await readFile(path.join(repo,"index.html"),"utf8")).matchAll(/<link\s+rel="stylesheet"\s+href="(src\/[^\"]+\.css)"/g)].map(match=>'/'+match[1]);
assert.deepEqual(stylePaths,['/src/styles/employee-events.css','/src/styles.css','/src/ui-system-pilot.css','/src/mobile-workspace.css','/src/icon-system.css','/src/vistos-workspace.css','/src/customer-directory.css','/src/vistos-module.css'],'The fixture must exercise the production stylesheet cascade');
const artPaths=new Set(['vistos','areas','connected','archive','attention'].map(name=>`/icons/vistos/${name}.svg`));
const sidebar=`<aside class="ui-pilot-sidebar" aria-label="Hlavní navigace aplikace"><div class="ui-pilot-brand"><span class="ui-pilot-brand__copy"><strong class="smart-brand-name">${SmartIcon('home')}Smart odpady</strong><small>Provozní systém</small></span></div><nav class="ui-pilot-nav" aria-label="Moduly"><section class="ui-pilot-nav__group" aria-label="Syntetická navigace"><p>Moduly</p><div class="ui-pilot-nav__items">${[['dashboard','Přehled'],['fleet','Vozový park'],['invoice','Pohledávky'],['customers','Vistos']].map(([icon,label])=>`<a class="ui-pilot-nav__item${label==='Vistos'?' ui-pilot-nav__item--active':''}" href="/vistos" data-link${label==='Vistos'?' aria-current="page"':''}><span class="ui-pilot-nav__icon" aria-hidden="true">${SmartIcon(icon)}</span><span>${label}</span></a>`).join('')}</div></section></nav><div class="ui-pilot-sidebar__footer"><span>Testovací náhled</span><small>Pouze syntetická data</small></div></aside>`;
const html=`<!doctype html><html lang="cs"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
${stylePaths.map(file=>`<link rel="stylesheet" href="${file}">`).join('')}
<div id="app"><main class="app-shell module-page module-theme-scope vistos-module-page ui-system-v2" data-ui-module="vistos">${sidebar}<div class="ui-system-v2__toolbar"><nav class="topbar" aria-label="Navigace"><a class="back-button" href="/vistos" data-link>Zpět na moduly</a></nav><div class="user-bar"><div class="user-bar__identity"><span class="user-bar__name">Syntetický uživatel</span><span class="user-bar__role">Testovací prostředí</span></div></div></div><div id="module"></div></main></div><script type="module">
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
  const isArt=artPaths.has(url.pathname),file=path.resolve(repo,isArt?"public":".","."+url.pathname);
  if(!isArt&&(!file.startsWith(repo+"/src/")||!['.css','.js'].includes(path.extname(file)))){response.writeHead(404);response.end();return;}
  try{response.setHeader("Content-Type",isArt?"image/svg+xml":file.endsWith(".css")?"text/css":"text/javascript");response.end(await readFile(file));}
  catch{response.writeHead(404);response.end();}
});
await new Promise(resolve=>server.listen(0,"127.0.0.1",resolve));
const origin=`http://127.0.0.1:${server.address().port}`;
const definitions=[['Company','Firmy'],['DirectoryBranch','Pobočky'],['Contact','Kontakty'],['Contract','Smlouvy'],['ContractRow','Položky smluv'],['ServiceList','Zakázkové listy'],['ServiceListItem','Položky zakázek'],['InvoiceIssued','Vydané faktury'],['Payment','Platby'],['Vehicle','Vozidla'],['AnalysesIvo','Rozbory'],['DirectoryWithBranch','Adresář firem a poboček']];
function entities(storedCount=60,{invoiceExisting=true,directoryAvailable=true}={}){
  return definitions.map(([entity,label])=>{
    const archived=entity==='Company'?storedCount:entity==='ServiceList'?2:entity==='InvoiceIssued'?3:0;
    const live=['Company','Contact','Vehicle'].includes(entity)||entity==='DirectoryWithBranch'&&directoryAvailable;
    const existing=entity==='InvoiceIssued'?invoiceExisting:['Contract','ContractRow'].includes(entity);
    const existingCount=existing?(entity==='InvoiceIssued'?7:entity==='Contract'?5:9):null;
    const liveLabel=entity==='Vehicle'?'Vozový park · živě':['Contact','DirectoryWithBranch'].includes(entity)?'Zákaznický adresář · živě':'Živý zdroj Vistosu';
    const defaultMode=existing?'existing':['Contact','Vehicle','DirectoryWithBranch'].includes(entity)&&live?'live':archived?'archive':live?'live':null;
    const sources=[
      {mode:'archive',label:'Archiv Vistos ve Smart',available:archived>0,count:archived,countVerified:true,countObservedAt:'2026-01-02T03:04:05Z',provider:'vistos',nativeModule:null,sourceEntity:entity,scopeDescription:'Syntetický částečný archiv.',completeness:'partial',syncStatus:entity==='ServiceList'?'blocked':archived?'enabled':'not_configured'},
      {mode:'live',label:liveLabel,available:live,count:null,countVerified:false,countObservedAt:null,provider:'vistos',nativeModule:entity==='Vehicle'?'fleet':'vistos',sourceEntity:entity,scopeDescription:'Živý syntetický zdroj; počet se ověří po otevření.',syncStatus:'on_demand'},
      {mode:'existing',label:entity==='InvoiceIssued'?'Evidence faktur ve Smart':'Evidence smluv ve Smart',available:existing,count:existingCount,countVerified:existing,countObservedAt:existing?'2026-01-02T03:04:05Z':null,provider:'vistos',nativeModule:entity==='InvoiceIssued'?'receivables':'collection-routes',sourceEntity:entity,scopeDescription:entity==='InvoiceIssued'?'Průběžná publikace; část údajů může být starší.':'Pouze aktuální komunální část smluv.',completeness:'partial',healthStatus:'partial',stale:entity==='InvoiceIssued',syncStatus:'managed_by_module'},
    ];
    return {entity,label,storedCount:archived,existingCount,sourceCount:entity==='ServiceList'?99:null,sourceCountVerified:false,source:defaultMode||'none',defaultMode,connected:!!defaultMode,readAvailable:!!defaultMode,liveReadAvailable:live,existingReadAvailable:existing,storageAvailable:true,sources,completeness:archived?'partial':'unknown',lastSyncAt:archived?'2026-01-02T03:04:05Z':null,status:entity==='Payment'?'blocked':defaultMode?'ready':'not_imported',importStatus:archived?'partial':'not_imported',syncStatus:sources.find(source=>source.mode===defaultMode)?.syncStatus||'not_configured',archiveSyncStatus:sources[0].syncStatus,error:entity==='Payment'?{code:'synthetic_unavailable',message:'Syntetický zdroj úhrad není dostupný'}:null};
  });
}
const columns=[{key:'Id',label:'ID',type:'number'},{key:'Name',label:'Název',type:'string'},{key:'Amount',label:'Částka',type:'decimal'},{key:'Active',label:'Aktivní',type:'boolean'},{key:'Modified',label:'Změněno',type:'datetime'},{key:'Empty',label:'Volitelné pole',type:'string'}];
function pagePayload(url,catalog){
  const entity=url.pathname.split('/').at(-1),page=Number(url.searchParams.get('page')),pageSize=Number(url.searchParams.get('pageSize'));
  const mode=url.searchParams.get('mode'),source=catalog.find(item=>item.entity===entity).sources.find(item=>item.mode===mode);
  const total=source.countVerified?source.count:60;
  let all=Array.from({length:total},(_,index)=>({id:String(index+1),values:{Id:index+1,Name:entity==='Company'&&index===0?'Žďárská syntetická firma <img src=x onerror="alert(1)">':`${entity} syntetický záznam ${index+1}`,Amount:entity==='InvoiceIssued'&&index===0?null:index===0?0:'123456789012345678.01',Active:false,Modified:'2026-01-02T03:04:05',Empty:null,Hidden:'HIDDEN_INTERNAL'},...(entity==='InvoiceIssued'&&index===0?{quality:{status:'review',amountsKnown:false,contradictory:true,flags:['synthetic_review']}}:{})}));
  if(url.searchParams.has('id'))all=all.filter(row=>row.id===url.searchParams.get('id'));
  return {entity,status:all.length?'ready':'empty',readOnly:true,columns,rows:all.slice((page-1)*pageSize,page*pageSize),pagination:{page,pageSize,total:all.length,hasPrevious:page>1,hasNext:page*pageSize<all.length},source:{...source,loadedAt:new Date().toISOString(),countVerified:true,orderVerified:true,filterVerified:true}};
}
async function verifyNavigation(page,entity=''){
  const nav=page.getByRole('navigation',{name:'Datové oblasti Vistosu',exact:true});
  assert.deepEqual(await nav.locator('a>span').allTextContents(),['Dashboard',...definitions.map(([,label])=>label)]);
  assert.equal(await page.locator('[data-vsm-nav],.vsm-mobile-nav').count(),0,'All viewports use the same direct links, without a hidden mobile selector');
  const layout=await nav.evaluate(element=>{
    const box=element.getBoundingClientRect();
    return {overflow:element.scrollWidth>element.clientWidth+1,links:[...element.querySelectorAll('a')].map(link=>{
      const rect=link.getBoundingClientRect(),label=link.querySelector('span');
      const words=[...label.textContent.matchAll(/\S+/gu)].map(match=>{
        const range=document.createRange();range.setStart(label.firstChild,match.index);range.setEnd(label.firstChild,match.index+match[0].length);
        const boxes=[...range.getClientRects()].filter(box=>box.width>0&&box.height>0);
        return {word:match[0],singleLine:boxes.length>0&&boxes.every(box=>Math.abs(box.top-boxes[0].top)<1)};
      });
      return {text:label.textContent,inside:rect.left>=box.left-1&&rect.right<=box.right+1&&rect.top>=box.top-1&&rect.bottom<=box.bottom+1,
        touch:rect.width>=44&&rect.height>=44,unclipped:label.scrollWidth<=label.clientWidth+1&&label.scrollHeight<=label.clientHeight+1,words};
    })};
  });
  assert.equal(layout.overflow,false,'The area navigation must never hide links in horizontal overflow');
  assert.equal(layout.links.length,13);
  for(const link of layout.links){assert.ok(link.inside,`Navigation clips ${link.text}`);assert.ok(link.touch,`Small target: ${link.text}`);assert.ok(link.unclipped,`Truncated label: ${link.text}`);assert.deepEqual(link.words.filter(word=>!word.singleLine),[],`Navigation splits words in ${link.text}`);}
  const current=nav.locator('[aria-current="page"]');
  assert.equal(await current.count(),1);
  assert.equal(new URL(await current.getAttribute('href'),'http://fixture').searchParams.get('entity')||'',entity);
  return nav;
}
let browser;
const errors=[],checks=[];
try{
  await mkdir(output,{recursive:true});
  browser=await chromium.launch({headless:true,...(process.env.PLAYWRIGHT_EXECUTABLE_PATH?{executablePath:process.env.PLAYWRIGHT_EXECUTABLE_PATH}:{})});
  for(const width of [320,375,768,1024,1440,2048]){
    const context=await browser.newContext({viewport:{width,height:950},serviceWorkers:'block'});
    await context.addInitScript(()=>{Storage.prototype.setItem=()=>{throw Error('Vistos must not persist source records in browser storage');};indexedDB.open=()=>{throw Error('Vistos must not open browser data stores');};});
    let failDashboard=true,failEntity=null,slowEntity=null,releaseSlow=null,stored=60,invoiceExisting=true,directoryAvailable=true;
    const calls=[],blocked=[],resourceErrors=[];
    await context.route('**/*',async route=>{
      const request=route.request(),url=new URL(request.url());
      if(url.origin!==origin){blocked.push(url.origin);return route.abort();}
      if(!url.pathname.startsWith('/api/'))return route.continue();
      assert.equal(request.method(),'GET','Navigation and refresh may never perform mutations');
      calls.push(url.pathname+url.search);
      const catalog=entities(stored,{invoiceExisting,directoryAvailable});
      if(url.pathname==='/api/vistos/entities')return route.fulfill({json:{entities:catalog,readOnly:true,loadedAt:new Date().toISOString()}});
      if(url.pathname==='/api/vistos/dashboard')return route.fulfill(failDashboard?{status:503,json:{code:'synthetic_unavailable',error:'INTERNAL SECRET'}}:{json:{entities:catalog,readOnly:true,loadedAt:new Date().toISOString()}});
      assert.ok(url.pathname.startsWith('/api/vistos/entities/'));
      const body=pagePayload(url,catalog),failure=failEntity;
      if(url.pathname.endsWith('/'+slowEntity)){slowEntity=null;await new Promise(resolve=>{releaseSlow=resolve;});}
      try{return await route.fulfill(failure?{status:failure,json:{code:'synthetic_unavailable',error:'INTERNAL SECRET'}}:{json:body});}catch(error){if(!request.failure())throw error;}
    });
    const page=await context.newPage();page.setDefaultTimeout(10000);page.on('pageerror',error=>errors.push(error.message));
    page.on('response',response=>{const url=new URL(response.url());if(response.status()>=400&&(url.pathname.startsWith('/src/')||artPaths.has(url.pathname)))resourceErrors.push(url.pathname);});
    await page.clock.install();
    await page.goto(origin+'/vistos');
    await page.getByRole('alert').waitFor();
    assert.equal(await page.locator('.vsm-kpis').count(),0,'Failed dashboard must not invent zero metrics');
    assert.equal((await page.locator('body').textContent()).includes('INTERNAL SECRET'),false);
    failDashboard=false;
    await page.getByRole('button',{name:'Zkusit znovu',exact:true}).click();
    await page.locator('.vsm-kpis').waitFor();
    assert.equal(await page.locator('.vsm-entity-card').count(),12);
    assert.equal(await page.locator('.vsm-kpis article').nth(1).locator('strong').textContent(),'8');
    assert.ok((await page.locator('.vsm-kpis article').nth(1).textContent()).includes('Připojené oblasti'));
    assert.equal(await page.locator('.vsm-kpis article').nth(2).locator('strong').textContent(),'3');
    assert.equal(await page.locator('.vsm-kpis article').nth(3).locator('strong').textContent(),'2');
    assert.ok((await page.locator('[data-vsm-kpi=attention]').textContent()).includes('Chyby a blokace'));
    assert.ok((await page.locator('[data-vsm-kpi=attention]').textContent()).includes('3 oblastí čeká na napojení'));
    assert.equal(await page.locator('[data-vsm-art]').count(),5);
    assert.deepEqual(await page.locator('[data-vsm-art]').evaluateAll(slots=>slots.map(slot=>slot.getAttribute('data-vsm-art')).sort()),['archive','areas','attention','connected','vistos']);
    assert.ok(await page.locator('[data-vsm-art]').evaluateAll(slots=>slots.every(slot=>slot.getAttribute('aria-hidden')==='true'&&(slot.tagName==='IMG'?slot.getAttribute('alt')==='':!!slot.querySelector('svg[aria-hidden=true]')))));
    await page.waitForFunction(()=>[...document.querySelectorAll('.vsm-art-icon[src]')].every(img=>img.complete&&img.naturalWidth>0));
    assert.ok(await page.locator('.vsm-art-icon[src]').evaluateAll(images=>images.every(img=>/^\/icons\/vistos\/(vistos|areas|connected|archive|attention)\.svg$/.test(new URL(img.src).pathname))));
    const theme=await page.locator('.vsm-header').evaluate(header=>({background:getComputedStyle(header).backgroundColor,title:getComputedStyle(header.querySelector('h1')).color,surface:getComputedStyle(header).getPropertyValue('--ui-v2-surface').trim()}));
    assert.deepEqual(theme,{background:'rgb(240, 242, 243)',title:'rgb(17, 25, 29)',surface:'#f0f2f3'},'The real shared UI tokens must reach the Vistos header');
    assert.equal(await page.locator('.vsm-bars').getByRole('link').count(),12,'Chart navigation must remain available as links');
    for(const entity of ['Contact','Vehicle']){
      const card=page.locator(`.vsm-entity-card[data-entity="${entity}"]`),bar=page.locator(`.vsm-bar-row[href$="entity=${entity}"]`);
      assert.equal(await card.locator('[data-state=connected]').textContent(),'Připojeno');
      assert.equal(await bar.locator('strong').textContent(),'Živý zdroj');
      assert.equal(await bar.locator('.vsm-bar-track').count(),0,'An unknown live count must not draw a zero bar');
      assert.equal((await card.textContent()).includes('Dosud nenačteno'),false);
    }
    assert.equal(calls.some(url=>url.startsWith('/api/vistos/entities/')),false,'The dashboard must not fetch every entity');
    assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1));
    const navigation=await verifyNavigation(page);
    await page.screenshot({path:path.join(output,`vistos-dashboard-${width}.png`)});
    await navigation.getByRole('link',{name:'Adresář firem a poboček',exact:true}).click();
    await page.locator('.vsm-table').waitFor();
    assert.equal(new URL(calls.at(-1),origin).pathname,'/api/vistos/entities/DirectoryWithBranch');
    const lastNavigation=await verifyNavigation(page,'DirectoryWithBranch');
    await lastNavigation.screenshot({path:path.join(output,`vistos-navigation-${width}.png`)});
    await lastNavigation.getByRole('link',{name:'Dashboard',exact:true}).click();
    await page.locator('.vsm-kpis').waitFor();
    await page.locator('.vsm-bar-row[href$="entity=Company"]').evaluate(link=>link.focus({preventScroll:true}));
    const beforeTick=calls.length,tick=page.waitForResponse(response=>new URL(response.url()).pathname==='/api/vistos/dashboard');
    await page.clock.fastForward(60001);await tick;
    await page.waitForFunction(()=>document.querySelector('[data-vsm-refresh]')?.disabled===false);
    assert.deepEqual(calls.slice(beforeTick),['/api/vistos/dashboard'],'Minute refresh must use metadata only');
    assert.equal(await page.locator('.vsm-bar-row[href$="entity=Company"]').evaluate(link=>link===document.activeElement),true,'Metadata refresh must preserve keyboard focus');
    stored=63;
    await page.getByRole('button',{name:'Obnovit přehled',exact:true}).click();
    await page.waitForFunction(()=>document.querySelector('.vsm-bar-row[href$="entity=Company"] strong')?.textContent==='63');
    assert.equal(await page.locator('[data-vsm-refresh]').evaluate(button=>button===document.activeElement),true,'Manual refresh restores focus after the disabled loading state');
    assert.equal(await page.locator('.vsm-kpis article').nth(1).locator('strong').textContent(),'8','Refreshing counts cannot change source coverage');
    await page.evaluate(()=>window.fixtureGo('/vistos?entity=Vehicle'));
    await page.locator('.vsm-table').waitFor();
    assert.equal(await page.locator('[data-vsm-mode]').inputValue(),'live','A connected fleet source must open despite an empty archive');
    assert.equal(new URL(calls.at(-1),origin).searchParams.get('mode'),'live');
    assert.ok((await page.locator('.vsm-source-grid').textContent()).includes('Vozový park · živě'));
    await page.evaluate(()=>window.fixtureGo('/vistos?entity=InvoiceIssued'));
    await page.locator('.vsm-table').waitFor();
    assert.equal(await page.locator('[data-vsm-mode]').inputValue(),'existing','Existing finance evidence takes the server-declared precedence');
    assert.equal(new URL(calls.at(-1),origin).searchParams.get('mode'),'existing');
    assert.equal(await page.locator('.vsm-record').count(),7);
    assert.equal(await page.locator('.vsm-row-quality').textContent(),'Částky vyžadují kontrolu');
    assert.ok((await page.locator('.vsm-section-head').textContent()).includes('Údaje mohou být starší'));
    assert.equal(await page.locator('.vsm-record').first().locator('td[data-label="Částka"]').textContent(),'Nevyplněno','Unknown amounts must not be presented as zero');
    assert.equal((await page.locator('.vsm-table').textContent()).includes('synthetic_review'),false,'Internal quality flags are not row data');
    assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1));
    await page.screenshot({path:path.join(output,`vistos-existing-${width}.png`)});
    invoiceExisting=false;failEntity=503;
    await page.getByRole('button',{name:'Obnovit přehled',exact:true}).click();
    await page.getByRole('alert').waitFor();
    assert.equal(await page.locator('[data-vsm-mode]').inputValue(),'archive');
    assert.equal(await page.locator('.vsm-table').count(),0,'A changed default source must clear retained rows before a failing read');
    invoiceExisting=true;failEntity=null;
    await page.evaluate(()=>window.fixtureGo('/vistos?entity=DirectoryBranch'));
    await page.getByRole('heading',{name:'Čtení zatím není dostupné'}).waitFor();
    await page.getByRole('link',{name:'Otevřít společný adresář firem a poboček',exact:true}).click();
    await page.locator('.vsm-table').waitFor();
    assert.ok((await page.locator('.vsm-section-head h2').textContent()).includes('Adresář firem a poboček'));
    assert.equal(new URL(calls.at(-1),origin).pathname,'/api/vistos/entities/DirectoryWithBranch');
    directoryAvailable=false;
    await page.evaluate(()=>window.fixtureGo('/vistos?entity=DirectoryBranch'));
    await page.getByRole('heading',{name:'Čtení zatím není dostupné'}).waitFor();
    assert.equal(await page.getByRole('link',{name:'Otevřít společný adresář firem a poboček',exact:true}).count(),0,'An unavailable shared directory must not be advertised');
    directoryAvailable=true;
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
    assert.equal(await page.locator('.vsm-table img').count(),0,'Source values cannot create images or markup');
    assert.ok((await page.locator('.vsm-table').textContent()).includes('<img src=x'));
    assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1));
    const beforeFilter=calls.length;
    await page.getByLabel('Filtr aktuální stránky',{exact:true}).fill('zdarska');
    assert.equal(await page.locator('.vsm-record').count(),1);
    assert.equal(calls.length,beforeFilter);
    await page.getByLabel('Filtr aktuální stránky',{exact:true}).fill('HIDDEN_INTERNAL');
    await page.getByRole('heading',{name:'Na této stránce není shoda',exact:true}).waitFor();
    await page.getByRole('button',{name:'Vymazat filtr stránky',exact:true}).click();
    const detailButton=page.getByRole('button',{name:'Detail záznamu 1',exact:true});
    await detailButton.focus();await detailButton.press('Enter');
    const detail=page.locator('.vsm-detail-row').first();
    assert.equal(await detail.getAttribute('hidden'),null);
    assert.equal(await detailButton.getAttribute('aria-expanded'),'true');
    assert.equal(await detailButton.getAttribute('aria-controls'),await detail.getAttribute('id'));
    await detailButton.press('Space');
    assert.equal(await detailButton.getAttribute('aria-expanded'),'false');
    assert.notEqual(await detail.getAttribute('hidden'),null);
    await detailButton.press('Enter');
    assert.equal(await page.getByRole('columnheader',{name:'ID',exact:true}).count(),1,'Mobile record cards must retain table header semantics');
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
    assert.deepEqual(resourceErrors,[],'Every requested stylesheet, script and approved icon must exist');
    checks.push({width,allTabsVisible:true,fullTabLabels:true,wholeTabWords:true,lastTabReachable:true,sharedStyleCascade:true,decorativeIcons:true,waitingVsBlocked:true,keyboardFocusPreserved:true,keyboardDetails:true,mobileTableHeaders:true,dynamicDashboard:true,metadataOnlyPolling:true,nativeSourcesWithoutArchive:true,existingSourcePrecedence:true,qualityBadges:true,sourceChangeClearsRows:true,sharedDirectoryLink:true,unknownCounts:true,escaping:true,exactId:true,pageFilterOnly:true,serverPaging:true,sourceMode:true,staleError:true,authorizationClearsRows:true,lateResponsesIgnored:true,noStorage:true,noMutations:true});
    await context.close();
  }
  assert.deepEqual(errors,[]);
  await writeFile(path.join(output,'results.json'),JSON.stringify({synthetic:true,productionVerified:false,checks},null,2));
  console.log(JSON.stringify({synthetic:true,productionVerified:false,checks}));
}finally{await browser?.close();await new Promise(resolve=>server.close(resolve));}
