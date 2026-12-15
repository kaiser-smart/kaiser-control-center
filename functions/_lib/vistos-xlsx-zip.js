// Restricted ZIP/OPC transport for the private Vistos XLSX decoder.
export const XLSX_ZIP_LIMITS = Object.freeze({ maxBytes:20000000, maxEntries:256,
  maxPartBytes:8388608, maxTotalBytes:67108864, maxExpansionRatio:200 });
const table=Uint32Array.from({length:256},(_,n)=>{let c=n;for(let i=0;i<8;i++)c=(c>>>1)^((c&1)?0xedb88320:0);return c>>>0;});
export function xlsxCrc32(bytes){let c=0xffffffff;for(const b of bytes)c=(c>>>8)^table[(c^b)&255];return (~c)>>>0;}
export function xlsxLimits(defaults, overrides, fail) {
 const out={...defaults};
 if(overrides!==undefined){
  if(!overrides||typeof overrides!=='object'||Array.isArray(overrides))fail('limits_invalid');
  for(const [k,v] of Object.entries(overrides)){
   if(!Object.prototype.hasOwnProperty.call(out,k)||!Number.isSafeInteger(v)||v<1||v>out[k])fail('limits_invalid');
   out[k]=v;
  }
 }
 return out;
}
export function openXlsxZip(input,limits,fail){
 if(!(input instanceof Uint8Array)&&!(input instanceof ArrayBuffer))fail('source_invalid');
 if(!input.byteLength||input.byteLength>limits.maxBytes)fail('source_limit');
 if(typeof SharedArrayBuffer!=='undefined'&&input.buffer instanceof SharedArrayBuffer)fail('source_invalid');
 const bytes=new Uint8Array(input instanceof ArrayBuffer?input.slice(0):input),v=new DataView(bytes.buffer);
 const u16=p=>v.getUint16(p,true),u32=p=>v.getUint32(p,true),n=bytes.length;
 const inRange=(p,len,end=n)=>{if(!Number.isSafeInteger(p)||p<0||len<0||p+len>end)fail('zip_invalid');};
 const ascii=(p,len)=>{inRange(p,len);let s='';for(const b of bytes.subarray(p,p+len)){
  if(b<32||b>126)fail('zip_name_unsupported');s+=String.fromCharCode(b);}return s;};
 const extra=(p,len)=>{const end=p+len;inRange(p,len);while(p<end){inRange(p,4,end);const id=u16(p),size=u16(p+2);p+=4;
  inRange(p,size,end);if([1,0x7075,0x9901].includes(id))fail('zip_extension_unsupported');p+=size;}};
 let end=-1;
 for(let p=n-22;p>=Math.max(0,n-65557);p--)if(u32(p)===0x06054b50&&p+22+u16(p+20)===n){end=p;break;}
 if(end<0||u16(end+4)||u16(end+6)||u16(end+8)!==u16(end+10))fail('zip_invalid');
 const count=u16(end+10),directory=u32(end+16),directorySize=u32(end+12);
 if(!count||count>limits.maxEntries||count===65535||directory===0xffffffff||directorySize===0xffffffff)fail('zip_directory_limit');
 if(directory+directorySize!==end)fail('zip_invalid');
 let p=directory,total=0;const entries=new Map(),ranges=[];
 for(let i=0;i<count;i++){
  inRange(p,46,end);if(u32(p)!==0x02014b50)fail('zip_invalid');
  const flags=u16(p+8),method=u16(p+10),crc=u32(p+16),compressed=u32(p+20),size=u32(p+24),
   nameLen=u16(p+28),extLen=u16(p+30),commentLen=u16(p+32),offset=u32(p+42);
  if(u16(p+6)>20||u16(p+34)||flags&~0x080e||![0,8].includes(method)||(method===0&&(flags&6)))fail('zip_feature_unsupported');
  if(!nameLen||nameLen>512||size===0xffffffff||compressed===0xffffffff||offset===0xffffffff)fail('zip_invalid');
  inRange(p,46+nameLen+extLen+commentLen,end);
  const name=ascii(p+46,nameLen);
  if(!/^[A-Za-z0-9_./[\]-]+$/.test(name)||name.startsWith('/')||name.split('/').some(s=>s==='.'||s==='..')
   ||name.includes('//')||/vba|externalLinks|embeddings|activeX|encryption/i.test(name))fail('zip_part_unsupported');
  if(entries.has(name))fail('zip_duplicate_part');
  extra(p+46+nameLen,extLen);total+=size;
  if(size>limits.maxPartBytes||total>limits.maxTotalBytes||(size>0&&(!compressed||size/compressed>limits.maxExpansionRatio)))fail('zip_expansion_limit');
  inRange(offset,30,directory);
  if(u32(offset)!==0x04034b50||u16(offset+4)>20||u16(offset+6)!==flags||u16(offset+8)!==method||u16(offset+10)!==u16(p+12)||u16(offset+12)!==u16(p+14))fail('zip_local_mismatch');
  const localName=u16(offset+26),localExtra=u16(offset+28);
  inRange(offset,30+localName+localExtra,directory);
  if(ascii(offset+30,localName)!==name)fail('zip_local_mismatch');
  extra(offset+30+localName,localExtra);
  for(const [at,wanted] of [[14,crc],[18,compressed],[22,size]]){
   const got=u32(offset+at);
   if(flags&8?got!==0&&got!==wanted:got!==wanted)fail('zip_local_mismatch');
  }
  const start=offset+30+localName+localExtra;inRange(start,compressed,directory);let finish=start+compressed;
  if(flags&8){
   inRange(finish,12,directory);if(u32(finish)===0x08074b50){inRange(finish,16,directory);finish+=4;}
   if(u32(finish)!==crc||u32(finish+4)!==compressed||u32(finish+8)!==size)fail('zip_descriptor_mismatch');
   finish+=12;
  }
  if(name.endsWith('/')&&(size||compressed))fail('zip_invalid');
  ranges.push([offset,finish]);entries.set(name,{name,start,compressed,size,crc,method});
  p+=46+nameLen+extLen+commentLen;
 }
 if(p!==end)fail('zip_invalid');
 ranges.sort((a,b)=>a[0]-b[0]);let boundary=0;
 for(const [start,finish] of ranges){if(start!==boundary)fail('zip_overlap_or_gap');boundary=finish;}
 if(boundary!==directory)fail('zip_overlap_or_gap');
 const readParts=new Set();let inflatedBytes=0;
 return {entries,sourceBytes:n,readParts,
  async read(name){
   const e=entries.get(name);if(!e||name.endsWith('/'))fail('part_missing');
   if(readParts.has(name))fail('part_repeated_read');
   let data=bytes.subarray(e.start,e.start+e.compressed);
   if(e.method===8){
    let reader;
    try{reader=new Blob([data]).stream().pipeThrough(new DecompressionStream('deflate-raw')).getReader();}
    catch{fail('decompression_unavailable');}
    const chunks=[];let length=0;
    try{for(;;){const item=await reader.read();if(item.done)break;length+=item.value.length;
      if(length>e.size||length>limits.maxPartBytes)fail('zip_expansion_limit');chunks.push(item.value);}}
    catch(error){await reader.cancel().catch(()=>{});if(error?.xlsxSafe)throw error;fail('zip_decompression_invalid');}
    finally{reader.releaseLock();}
    data=new Uint8Array(length);let at=0;for(const c of chunks){data.set(c,at);at+=c.length;}
   }
   if(data.length!==e.size||xlsxCrc32(data)!==e.crc)fail('zip_integrity_conflict');
   inflatedBytes+=data.length;if(inflatedBytes>limits.maxTotalBytes)fail('zip_expansion_limit');
   readParts.add(name);return data;
  }
 };
}
