import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import { fccOperatingWindow, fccIsOpenAt } from "../src/data/collectionRouteFccSchedule.js";
import { calculateCollectionRoutesReadonlyPlan } from "../src/data/collectionRoutesReadonlyCalculator.js";
import { productionDriverDumpSites } from "../functions/_lib/collection-route-production-dump-sites.js";

assert.equal(fccOperatingWindow("2026-12-07").open,true);
for(const date of ["2026-12-05","2026-12-06","2026-12-24","2026-12-25","2026-04-03","2026-04-06","2027-03-26","2027-03-29","invalid","2026-02-30"]) assert.equal(fccOperatingWindow(date).open,false,date);
for(const md of ["01-01","05-01","05-08","07-05","07-06","09-28","10-28","11-17","12-24","12-25","12-26"]) assert.match(fccOperatingWindow("2026-"+md).note,/svátku/);
assert.equal(fccOperatingWindow("2026-04-07").open,true);
assert.equal(fccIsOpenAt(new Date("2026-12-07T04:59:00Z")),false);
assert.equal(fccIsOpenAt(new Date("2026-12-07T05:00:00Z")),true);
assert.equal(fccIsOpenAt(new Date("2026-12-07T12:59:00Z")),true);
assert.equal(fccIsOpenAt(new Date("2026-12-07T13:00:00Z")),false);
assert.equal(fccIsOpenAt(new Date("2026-07-13T04:00:00Z")),true);
assert.equal(fccIsOpenAt(new Date("2026-07-13T12:00:00Z")),false);
const makePlan=routeDate=>calculateCollectionRoutesReadonlyPlan({routeDate,eligibleRows:[{sourceRowId:"plastic"}],sourceRows:[{id:"plastic",rowNumber:1,summary:{wasteType:"PLAST",containerVolume:1100,containerCount:1}}]});
assert.equal(makePlan("2026-12-07").blockers.length,0);
for(const date of ["2026-12-06","2026-12-24","2027-03-29"]) assert.ok(makePlan(date).blockers.some(x=>x.includes("FCC")));
assert.equal(productionDriverDumpSites({wasteType:"PLAST",routeDate:"2026-12-07"})[0].requiresOperatingHoursVerification,false);
for(const date of ["2026-12-06","2026-12-24"]) assert.deepEqual(productionDriverDumpSites({wasteType:"PLAST",routeDate:date}),[]);
assert.equal(productionDriverDumpSites({wasteType:"SKO",routeDate:"2026-12-06"})[0].id,"sako-brno");

// Exercise the actual HERE problem builder without importing unrelated live integrations.
const hereSource=readFileSync(new URL("../functions/_lib/collection-route-here-optimization.js",import.meta.url),"utf8").replace(/^import[\s\S]*?;\n/gm,"").replace(/^export /gm,"");
const scope={fccOperatingWindow,Intl,Date,Map,Set,URL,URLSearchParams,console};
vm.runInNewContext(hereSource+"\nglobalThis.fccProblemBuilder=buildCollectionRouteHereProblem;",scope);
const vehicle={code:"A",registration:"3BN 3558",capacitiesTons:{PLAST:1},truck:{heightCm:350,widthCm:240,lengthCm:850,grossWeightKg:19000,currentWeightKg:19000}};
const readiness=routeDate=>({ready:true,routeDate,wasteType:"PLAST",_settings:{config:{timezone:"Europe/Prague",requiredVehicleCodes:["A"],depot:{latitude:49.19,longitude:16.67},shift:{start:"06:00",end:"16:00"},vehicles:[vehicle],dumpSites:[{id:"fcc-brno",wasteTypes:["PLAST"],latitude:49.19,longitude:16.66,serviceMinutes:15}]}},_stops:[{sourceRowId:"plastic",latitude:49.2,longitude:16.6,serviceSeconds:300,weightKg:20}]});
const p=scope.fccProblemBuilder(readiness("2026-12-07"));
assert.equal(p.fleet.types[0].shifts[0].end.time,"2026-12-07T14:00:00+01:00");
assert.equal(p.fleet.types[0].shifts[0].reloads[0].times[0][0],"2026-12-07T06:00:00+01:00");
assert.equal(p.fleet.types[0].shifts[0].reloads[0].times[0][1],"2026-12-07T14:00:00+01:00");
const summer=scope.fccProblemBuilder(readiness("2026-07-13"));
assert.match(summer.fleet.types[0].shifts[0].end.time,/14:00:00\+02:00$/);
assert.throws(()=>scope.fccProblemBuilder(readiness("2026-12-06")),e=>e.code==="collection_route_fcc_closed");
assert.throws(()=>scope.fccProblemBuilder(readiness("2026-12-24")),e=>e.code==="collection_route_fcc_closed");
console.log("FCC working-day, Czech holiday, local-time, planner and HERE window checks passed.");
