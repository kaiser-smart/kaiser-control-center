import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { filterVistosPage, validVistosPage, vistosCellText, renderVistosDashboard } from "../src/components/VistosModule.js";
import { vistosModuleQuery, vistosModuleRoute } from "../src/data/vistosModuleRoutes.js";
import { materializeReceivablesUiSource, RECEIVABLES_UI_PATCH_URL } from "./receivables-ui-source.mjs";

test("entity navigation preserves only an exact identity and a bounded supported page", () => {
  for (const search of ["?entity=Company&page=0", "?entity=Company&page=Infinity", "?entity=Company&pageSize=10000", "?entity=Company&id=0", "?entity=Company&id=9007199254740992", "?entity=Company&id=2&page=2", "?entity=Company&id=1&id=2", "?entity=../settings", "?entity=Company&mode=write"]) {
    assert.equal(vistosModuleQuery(search).valid,false,search);
  }
  const query = vistosModuleQuery("?entity=Company&pageSize=8&id=42&mode=live");
  assert.equal(query.valid,true);
  assert.equal(vistosModuleRoute(query),"/vistos?entity=Company&pageSize=8&id=42&mode=live");
  assert.equal(vistosModuleRoute(),"/vistos/dashboard");
});

test("the displayed page must match the requested entity, page and exact ID", () => {
  const query = vistosModuleQuery("?entity=Company&id=42");
  const payload = {entity:"Company",status:"ready",readOnly:true,columns:[{key:"Name",label:"Název"}],rows:[{id:"42",values:{Name:"Syntetická firma"}}],pagination:{page:1,pageSize:25,total:1,hasNext:false,hasPrevious:false},source:{countVerified:true,orderVerified:true,filterVerified:true}};
  assert.equal(validVistosPage(payload,query),true);
  for(const change of [{entity:"Contact"},{readOnly:false},{status:"blocked"},{source:{...payload.source,countVerified:false}},{pagination:{...payload.pagination,page:2}},{pagination:{...payload.pagination,total:2}},{rows:[{id:"43",values:{Name:"Cizí záznam"}}]},{columns:[{key:"Name"},{key:"Name"}]}]) {
    assert.equal(validVistosPage({...payload,...change},query),false);
  }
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

test("dashboard uses observed stored counts and never presents unknown or sample counts as complete", () => {
  const entities=[{entity:"Company",label:'Firmy <img src=x onerror="alert(1)">',storedCount:3,sourceCount:7,sourceCountVerified:false,completeness:"sample",status:"partial",syncStatus:"blocked"},{entity:"Payment",label:"Úhrady",storedCount:null,sourceCount:null,completeness:"unknown",status:"blocked",error:{message:"Zdroj není dostupný"}}];
  const html=renderVistosDashboard({entities});
  assert.ok(html.includes("&lt;img"));
  assert.equal(html.includes("<img"),false);
  assert.match(html,/Počet ověřen u 1 z 2 oblastí/);
  assert.match(html,/Vzorek/);
  assert.match(html,/Neověřeno/);
  assert.match(html,/Zdroj není dostupný/);
  assert.match(html,/Poslední známý rozsah/);
  assert.match(html,/7 · neověřeno/);
  assert.match(html,/Vyžaduje řešení<\/span><strong>2<\/strong>/);
  assert.equal(html.includes("Úplnost ověřena"),false);
});

test("the exact app patch mounts Vistos with its permission gate and keeps the customer directory", () => {
  const app=materializeReceivablesUiSource(readFileSync(new URL("../src/app.js",import.meta.url),"utf8"),readFileSync(RECEIVABLES_UI_PATCH_URL,"utf8"));
  assert.match(app,/if \(vistosModulePageRoutes\.has\(path\)\) \{\s+if \(!canViewModule\(user, "vistos"\)\)/);
  assert.match(app,/mountVistosModule\(app, \{ apiJson, user: currentUser\(\)/);
  assert.match(app,/if \(customerDirectoryPageRoutes\.has\(path\)\)/);
  assert.match(app,/function formatReceivableCurrencyTotals\(/);
});
