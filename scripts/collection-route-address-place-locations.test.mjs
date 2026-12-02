import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { collectionRouteAddressPlaceLocations, matchedAddressPlace } from "../functions/_lib/collection-route-address-place-locations.js";

const sqlite = new DatabaseSync(":memory:");
sqlite.exec(readFileSync(new URL("../migrations/modular/core/0010_collection_route_address_place_locations.sql",import.meta.url),"utf8"));
const db = { prepare(sql) { return {bind(...values){return {
  async all(){return {results:sqlite.prepare(sql).all(...values)};},
  async run(){return sqlite.prepare(sql).run(...values);}
};}};}, async batch(statements){sqlite.exec("BEGIN");try{for(const s of statements)await s.run();sqlite.exec("COMMIT");}catch(e){sqlite.exec("ROLLBACK");throw e;}} };
const item = {id:"here:test-address",resultType:"houseNumber",houseNumberType:"PA",address:{countryCode:"CZE",label:"Brno, Podveská 1344/28"},position:{lat:49.22,lng:16.55},scoring:{queryScore:1,fieldScore:{houseNumber:1,city:1,streets:[1]}}};
assert.equal(matchedAddressPlace([item]),item);
assert.equal(matchedAddressPlace([{...item,houseNumberType:"interpolated"}]),null);
assert.equal(matchedAddressPlace([{...item,scoring:{...item.scoring,fieldScore:{...item.scoring.fieldScore,houseNumber:0.96}}}]),null);
assert.equal(matchedAddressPlace([item,{...item,id:"here:ambiguous"}]),null);
assert.equal(matchedAddressPlace([{...item,position:{lat:0,lng:0}}]),null);
let calls = [];
const env={HERE_MAPS_API_KEY:"test-key",__HERE_GEOCODING_FETCH:async url=>{
  calls.push(new URL(url));return Response.json({items:[item]});
}};
const stop={id:"one",addressText:"Wrong loading address",sourceSummary:{addressPlaceRaw:"Brno, Podveská 1344/28",latitude:48.1,longitude:18.9}};
const located=await collectionRouteAddressPlaceLocations(env,db,[stop]);
assert.equal(calls[0].searchParams.get("q"),stop.sourceSummary.addressPlaceRaw);
assert.equal(located[0].addressText,stop.sourceSummary.addressPlaceRaw);
assert.equal(located[0].sourceSummary.locationSource,"ContractRow.PickupAddressRuian");
assert.equal(located[0].sourceSummary.latitude,49.22);
assert.equal(stop.sourceSummary.latitude,48.1,"Stored source snapshot stays immutable");
await collectionRouteAddressPlaceLocations(env,db,[stop]);
assert.equal(calls.length,1,"Matched address is cached");
const absent=await collectionRouteAddressPlaceLocations(env,db,[{...stop,sourceSummary:{latitude:48.1,longitude:18.9},stationName:"Never geocode this"}]);
assert.equal(absent[0].sourceSummary.latitude,null);
assert.equal(calls.length,1,"No station name or loading-address fallback");
const pending=Array.from({length:12},(_,i)=>({...stop,id:String(i),sourceSummary:{addressPlaceRaw:`Brno, Ulice ${i+100}`}}));
calls=[];
await collectionRouteAddressPlaceLocations(env,db,pending);
assert.equal(calls.length,8,"Bound provider calls per route detail");
await collectionRouteAddressPlaceLocations(env,db,pending);
assert.equal(calls.length,12,"Subsequent detail loads finish remaining addresses");
const failed=await collectionRouteAddressPlaceLocations({...env,__HERE_GEOCODING_FETCH:async()=>new Response(null,{status:403})},db,[{...stop,sourceSummary:{addressPlaceRaw:"Brno, Nenalezená 8"}}]);
assert.equal(failed[0].sourceSummary.latitude,null);
assert.equal(failed[0].sourceSummary.locationQuality,"address-location-unresolved");
console.log("Authoritative Vistos address-place location tests passed");
