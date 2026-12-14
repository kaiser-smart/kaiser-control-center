import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { filterVistosPage, validVistosPage, vistosCellText, renderVistosDashboard,
  vistosEntitySources, vistosEntityDefaultMode, vistosEntityConnected } from "../src/components/VistosModule.js";
import { vistosModuleQuery, vistosModuleRoute } from "../src/data/vistosModuleRoutes.js";
import { materializeReceivablesUiSource, RECEIVABLES_UI_PATCH_URL } from "./receivables-ui-source.mjs";
const dashboardMetric = (html,name) => html.match(new RegExp(`<article data-vsm-kpi="${name}">[\\s\\S]*?<strong>([^<]+)</strong>`))?.[1];

test("entity navigation preserves only an exact identity and a bounded supported page", () => {
  for (const search of ["?entity=Company&page=0", "?entity=Company&page=Infinity", "?entity=Company&pageSize=10000", "?entity=Company&id=0", "?entity=Company&id=9007199254740992", "?entity=Company&id=2&page=2", "?entity=Company&id=1&id=2", "?entity=../settings", "?entity=Company&mode=write"]) {
    assert.equal(vistosModuleQuery(search).valid,false,search);
  }
  const query = vistosModuleQuery("?entity=Company&pageSize=8&id=42&mode=live");
  assert.equal(query.valid,true);
  assert.equal(vistosModuleRoute(query),"/vistos?entity=Company&pageSize=8&id=42&mode=live");
  const existing = vistosModuleQuery("?entity=InvoiceIssued&mode=existing");
  assert.equal(existing.valid,true);
  assert.equal(vistosModuleRoute(existing),"/vistos?entity=InvoiceIssued&mode=existing");
  assert.equal(vistosModuleRoute(),"/vistos/dashboard");
});

test("the displayed page must match the requested entity, page and exact ID", () => {
  const query = vistosModuleQuery("?entity=Company&id=42");
  const payload = {entity:"Company",status:"ready",readOnly:true,columns:[{key:"Name",label:"Název"}],rows:[{id:"42",values:{Name:"Syntetická firma"}}],pagination:{page:1,pageSize:25,total:1,hasNext:false,hasPrevious:false},source:{countVerified:true,orderVerified:true,filterVerified:true}};
  assert.equal(validVistosPage(payload,query),true);
  for(const change of [{entity:"Contact"},{readOnly:false},{status:"blocked"},{source:{...payload.source,countVerified:false}},{pagination:{...payload.pagination,page:2}},{pagination:{...payload.pagination,total:2}},{rows:[{id:"43",values:{Name:"Cizí záznam"}}]},{columns:[{key:"Name"},{key:"Name"}]}]) {
    assert.equal(validVistosPage({...payload,...change},query),false);
  }
  assert.equal(validVistosPage({...payload,source:{...payload.source,mode:"existing"}},{...query,mode:"existing"}),true);
  assert.equal(validVistosPage({...payload,source:{...payload.source,mode:"archive"}},{...query,mode:"existing"}),false);
});

test("source values preserve null, missing, zero, false and exact decimal strings", () => {
  assert.equal(vistosCellText(null),"Nevyplněno");
  assert.equal(vistosCellText(undefined),"Nedostupné");
  assert.equal(vistosCellText(0),"0");
  assert.equal(vistosCellText(false),"Ne");
  assert.equal(vistosCellText("123456789012345678.01"),"123456789012345678.01");
  assert.equal(vistosCellText({id:"5",caption:"Subjekt ze zdroje",state:"source_reference",targetVerified:false}),"Subjekt ze zdroje · zdrojové ID 5");
});

test("page text filtering is accent-insensitive and uses only disclosed columns", () => {
  const columns=[{key:"Name"}];
  const rows=[{id:"1",values:{Name:"Žďárská syntetická firma",privateField:"HIDDEN"}},{id:"2",values:{Name:"Jiný subjekt"}}];
  assert.deepEqual(filterVistosPage(rows,columns,"zdarska firma"),[rows[0]]);
  assert.deepEqual(filterVistosPage(rows,columns,"HIDDEN"),[]);
  assert.deepEqual(filterVistosPage(rows,columns,""),rows);
});

test("dashboard separates archive completeness, connection coverage and historical source counts", () => {
  const entities=[{entity:"Company",label:'Firmy <img src=x onerror="alert(1)">',storedCount:3,storageAvailable:true,sourceCount:7,sourceCountVerified:false,completeness:"sample",status:"partial",syncStatus:"blocked"},{entity:"Payment",label:"Úhrady",storedCount:null,sourceCount:null,completeness:"unknown",status:"blocked",error:{message:"Zdroj není dostupný"}}];
  const html=renderVistosDashboard({entities});
  assert.ok(html.includes("&lt;img"));
  assert.doesNotMatch(html,/<img[^>]+(?:src=x|onerror=)/);
  assert.equal(dashboardMetric(html,"connected"),"1");
  assert.equal(dashboardMetric(html,"archive"),"1");
  assert.match(html,/Vzorek/);
  assert.match(html,/Neověřeno/);
  assert.match(html,/Zdroj není dostupný/);
  assert.match(html,/Poslední známý rozsah/);
  assert.match(html,/7 · neověřeno/);
  assert.equal(dashboardMetric(html,"attention"),"2");
  assert.match(html,/Chyby a blokace/);
  assert.equal(html.includes("Úplnost ověřena"),false);
});

test("native live sources remain connected with an empty archive and without inventing a zero count", () => {
  const entities=[['Contact','Kontakty','Zákaznický adresář · živě'],['Vehicle','Vozidla','Vozový park · živě']].map(([entity,label,sourceLabel]) => ({
    entity,label,storedCount:0,connected:true,defaultMode:"live",completeness:"unknown",status:"not_imported",syncStatus:"on_demand",archiveSyncStatus:"not_configured",
    sources:[{mode:"archive",label:"Archiv Vistos ve Smart",available:false,count:0,countVerified:true},
      {mode:"live",label:sourceLabel,available:true,count:null,countVerified:false}],
  }));
  for(const item of entities) {
    assert.equal(vistosEntityConnected(item),true);
    assert.equal(vistosEntityDefaultMode(item),"live");
  }
  const html=renderVistosDashboard({entities});
  assert.equal(dashboardMetric(html,"connected"),"2");
  assert.match(html,/2 z 2 datových oblastí má připojený zdroj/);
  assert.match(html,/Vozový park · živě/);
  assert.match(html,/Zákaznický adresář · živě/);
  assert.match(html,/Aktualizace zdroje/);
  assert.match(html,/Při otevření seznamu/);
  assert.equal((html.match(/<strong>Živý zdroj<\/strong>/g)||[]).length,2);
  assert.equal(html.includes("vsm-bar-track"),false,"Unknown live counts must not render zero-length numeric bars");
  assert.equal(html.includes("Dosud nenačteno"),false);
});

test("waiting connections remain separate from blocked sources and partial data is not a failure", () => {
  const pending={entity:"Company",label:"Firmy",connected:false,storedCount:null,completeness:"unknown",status:"not_imported",syncStatus:"not_configured",sources:[]};
  const partial={entity:"Contact",label:"Kontakty",connected:true,storedCount:0,completeness:"unknown",status:"ready",syncStatus:"on_demand",defaultMode:"live",sources:[
    {mode:"live",available:true,count:null,countVerified:false,completeness:"partial",healthStatus:"partial",stale:true}
  ]};
  const html=renderVistosDashboard({entities:[pending,partial]});
  assert.equal(dashboardMetric(html,"attention"),"0");
  assert.equal(dashboardMetric(html,"connected"),"1");
  assert.match(html,/1 oblastí čeká na napojení/);
  assert.match(html,/<dt>Čeká na napojení<\/dt><dd>1<\/dd>/);
  assert.match(html,/data-vsm-art="attention"[^>]*><svg[^>]*data-icon="time"/);
  assert.match(html,/Údaje mohou být starší/);
  assert.match(html,/Při otevření seznamu/);
  assert.doesNotMatch(html,/Úplnost ověřena/);
  const blocked=renderVistosDashboard({entities:[pending,{...partial,status:"blocked",syncStatus:"blocked"}]});
  assert.equal(dashboardMetric(blocked,"attention"),"1");
  assert.match(blocked,/Blokace může souviset i s oprávněním/);
  assert.match(blocked,/data-vsm-art="attention"[^>]*><svg[^>]*data-icon="warning"/);
  assert.match(blocked,/Sama nespouští synchronizaci/);
});

test("dashboard links keep link semantics and decorative icon slots do not replace labels", () => {
  const html=renderVistosDashboard({entities:[{entity:"Vehicle",label:"Vozidla",connected:true,storedCount:0,defaultMode:"live",sources:[{mode:"live",available:true,count:null,countVerified:false}]}]});
  assert.match(html,/<ul class="vsm-bars"[^>]*>[\s\S]*?<li><a href="\/vistos\?entity=Vehicle"/);
  assert.doesNotMatch(html,/<a[^>]+role="listitem"/);
  for(const name of ["areas","connected","archive","attention"]) assert.match(html,new RegExp(`data-vsm-art="${name}"[^>]*aria-hidden="true"`));
  for(const title of ["Datové oblasti","Připojené oblasti","Oblasti s archivními záznamy","Chyby a blokace"]) assert.ok(html.includes(title));
  assert.doesNotMatch(html,/<img[^>]*src="https?:/);
});

test("existing source precedence is explicit and overlapping source counts are never summed", () => {
  const item={entity:"InvoiceIssued",label:"Vydané faktury",storedCount:101,existingCount:202,connected:true,defaultMode:"existing",
    completeness:"partial",status:"ready",syncStatus:"managed_by_module",archiveSyncStatus:"enabled",sources:[
      {mode:"archive",label:"Archiv Vistos ve Smart",available:true,count:101,countVerified:true},
      {mode:"existing",label:"Evidence faktur ve Smart",available:true,count:202,countVerified:true,
        scopeDescription:"Syntetická částečná evidence; rozsah celého Vistosu není potvrzen.",
        completeness:"partial",healthStatus:"partial",stale:true},
      {mode:"live",label:"Živý zdroj",available:false,count:null,countVerified:false},
    ]};
  assert.equal(vistosEntityDefaultMode(item),"existing");
  assert.equal(vistosEntityDefaultMode({...item,defaultMode:"live"}),"existing","An unavailable preferred source is not selected");
  const html=renderVistosDashboard({entities:[item]});
  assert.match(html,/Evidence faktur ve Smart/);
  assert.match(html,/<strong>202<\/strong>/);
  assert.match(html,/<dt>Archiv Vistos<\/dt><dd>101<\/dd>/);
  assert.doesNotMatch(html,/<(?:strong|dd)>303<\//,"Overlapping source counts must not become a displayed total");
  assert.equal(html.includes("Součet ověřených uložených počtů"),false);
  assert.match(html,/Počty různých zdrojů se nesčítají/);
  assert.match(html,/Syntetická částečná evidence/);
  assert.match(html,/Ve stávajícím modulu/);
  assert.match(html,/Údaje mohou být starší/);
  assert.match(html,/vsm-source-status.*Částečná data/);
});

test("source counts require their own verification and no-mode availability supports cached catalogs", () => {
  const oldLive={entity:"Contact",source:"live",storedCount:0,liveReadAvailable:true,readAvailable:true,status:"not_imported"};
  assert.equal(vistosEntityDefaultMode(oldLive),"live");
  assert.equal(vistosEntityConnected(oldLive),true);
  const sources=vistosEntitySources({sources:[{mode:"existing",available:true,count:"42",countVerified:true},
    {mode:"live",available:true,count:42,countVerified:false}]});
  assert.equal(sources[0].count,null);
  assert.equal(sources[0].countVerified,false);
  assert.equal(sources[1].countVerified,false);
  const empty={connected:true,defaultMode:"existing",sources:[{mode:"existing",available:true,count:0,countVerified:true}]};
  assert.equal(vistosEntityDefaultMode(empty),"existing","A verified empty source is still connected");
  assert.equal(vistosEntityConnected(empty),true);
});

test("the exact app patch mounts Vistos with its permission gate and keeps the customer directory", () => {
  const app=materializeReceivablesUiSource(readFileSync(new URL("../src/app.js",import.meta.url),"utf8"),readFileSync(RECEIVABLES_UI_PATCH_URL,"utf8"));
  assert.match(app,/if \(vistosModulePageRoutes\.has\(path\)\) \{\s+if \(!canViewModule\(user, "vistos"\)\)/);
  assert.match(app,/mountVistosModule\(app, \{ apiJson, user: currentUser\(\)/);
  assert.match(app,/if \(customerDirectoryPageRoutes\.has\(path\)\)/);
  assert.match(app,/function formatReceivableCurrencyTotals\(/);
});
