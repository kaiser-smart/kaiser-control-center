import {test} from 'node:test';
import assert from 'node:assert/strict';
import {withVerifiedReferenceLabels as apply} from '../functions/_lib/vistos-reference-labels.js';
const source={value:14623,availability:'unverified',disclosure:'operational',stale:false};
const rules={verifiedReferenceLabels:{UOM_FK:{'14623':'vzorek'}}};
test('verified lookup preserves source identity, provenance and input',()=>{
 const fields={UOM_FK:source};const result=apply(fields,rules);
 assert.equal(result.UOM_FK,source);assert.equal(result.UOM_FK_Caption.value,'vzorek');
 assert.equal(result.UOM_FK_Caption.source,'verified_reference_lookup');
 assert.equal(fields.UOM_FK_Caption,undefined);
});
test('unknown, absent, forbidden and stale fields cannot gain a caption',()=>{
 for(const fields of [{},{UOM_FK:{...source,value:99}},{UOM_FK:{...source,availability:'forbidden'}},{UOM_FK:{...source,stale:true}}])
 assert.equal(apply(fields,rules).UOM_FK_Caption,undefined);
});
test('an existing source caption takes precedence; mappings never cross entity rules',()=>{
 const fields={UOM_FK:source,UOM_FK_Caption:{value:'source caption',availability:'known'}};
 assert.equal(apply(fields,rules).UOM_FK_Caption.value,'source caption');
 assert.equal(apply({UOM_FK:source},{}).UOM_FK_Caption,undefined);
});
