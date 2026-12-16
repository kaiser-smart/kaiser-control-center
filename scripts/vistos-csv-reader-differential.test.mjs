import assert from 'node:assert/strict';
import {test,after} from 'node:test';
import {readFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {readVistosCsv as candidate,VISTOS_CSV_LIMITS} from './lib/vistos-csv-reader-optimized.mjs';
const path=join(process.env.VISTOS_BOUND_FIXTURES,'csv/functions/_lib/vistos-csv-reader.js');
const raw=readFileSync(path);
assert.equal(createHash('sha1').update('blob '+raw.length+'\0').update(raw).digest('hex'),'4624cbd94c34315d865fd73838697b80baffea42');
const {readVistosCsv:baseline,VISTOS_CSV_LIMITS:baselineLimits}=await import(pathToFileURL(path).href);
assert.deepEqual(VISTOS_CSV_LIMITS,baselineLimits);
const enc=s=>new TextEncoder().encode(s);
let comparisons=0;
function encode(s,encoding){
 if(encoding==='utf-8')return enc(s);
 const b=Buffer.from(s,'utf16le');
 if(encoding==='utf-16be')b.swap16();
 return new Uint8Array(b);
}
async function trace(reader,bytes,opts,width=65536,{stop=false,fault=false}={}){
 const state={reads:0,closed:false},events=[];
 const source=(async function*(){
  try{
   state.reads++;yield new Uint8Array(0);
   for(let at=0;at<bytes.length;at+=width){state.reads++;yield bytes.subarray(at,at+width);}
   if(fault)throw Error('PRIVATE_TRANSPORT');
  }finally{state.closed=true;}
 })();
 let error=null;
 try{
  for await(const e of reader(source,{format:'csv',delimiter:';',encoding:'utf-8',...opts})){
   events.push(e);if(stop)break;
  }
 }catch(e){error=Object.fromEntries(['name','message','code','line','column','recordNumber','cellNumber','sourceBytesRead'].map(k=>[k,e[k]]));}
 return {events,error,...state};
}
async function same(bytes,opts={},width=65536,transport={}){
 const a=await trace(baseline,bytes,opts,width,transport),b=await trace(candidate,bytes,opts,width,transport);
 assert.deepEqual(b,a,'identical full events, counters, safe errors and source lifecycle');
 comparisons++;return b;
}
test('exact boundary positions for cell/record errors and their equal-position priority',async()=>{
 for(const encoding of ['utf-8','utf-16le','utf-16be'])for(const [text,limits] of [
  ['Id\n'+'x'.repeat(100001),{}],['Id\n'+'x'.repeat(100000),{}],
  ['Id;Name\r\n1;"abc😀xyz";tail',{maxCellChars:5}],
  ['Id\nabcde',{maxCellChars:3,maxRecordChars:3}],
  ['Id\n'+'x'.repeat(65),{maxCellChars:32,maxRecordChars:32}],
  ['Id\n'+'x'.repeat(65),{maxCellChars:32,maxRecordChars:33}],
  ['Id\n'+'x'.repeat(65),{maxCellChars:33,maxRecordChars:32}],
  ['Id\n"'+'x'.repeat(65)+'"',{maxCellChars:32,maxRecordChars:33}],
  ['Id\n"'+'x'.repeat(65)+'"',{maxCellChars:32,maxRecordChars:34}],
  ['Id\n'+'x'.repeat(15)+'😀tail',{maxCellChars:17,maxRecordChars:17}],
  ['Id\nabcde',{maxCellChars:3,maxRecordChars:4}],
  ['Id\nabcde',{maxCellChars:4,maxRecordChars:3}],
  ['Id\r\nabc\rz',{maxRecordChars:3}],
  ['Id\n"abc"x',{maxRecordChars:5}],['Id\n"abc"x',{maxRecordChars:6}],
  ['Id\nabc"tail',{}],['Id\n'+'x'.repeat(65535)+'\0',{}]
 ])for(const width of [23,4096,65536])await same(encode(text,encoding),{encoding,limits},width);
});
test('plain spans preserve whitespace, formulas, Unicode code units and syntactic separators',async()=>{
 for(const delimiter of [',',';','\t'])for(const encoding of ['utf-8','utf-16le','utf-16be']){
  const text='\uFEFFId'+delimiter+'Name\r\n1'+delimiter+'"'+('č😀 \t,;=x'.repeat(100))+'""last"\r\n2'+delimiter+'  text  \n';
  for(const width of [1,2,7,65536])await same(encode(text,encoding),{delimiter,encoding},width);
 }
 const cp=Uint8Array.from([...enc('Id;Name\r\n1;'),0x8e,0x6c,0x75,0x9d,0x6f,0x75,0xe8,0x6b,0xfd,...enc('\r\n2;"x;y""z"')]);
 for(const width of [1,3,65536])await same(cp,{encoding:'windows-1250'},width);
 const longCp=Uint8Array.from([...enc('Id;Name\r\n1;'),...Array(128).fill(0x8e)]);
 for(const width of [1,3,65536])await same(longCp,{encoding:'windows-1250'},width);
});
test('deterministic malformed text and lowered limit profiles match baseline',async()=>{
 let seed=0x5ca11e;
 const rnd=n=>{seed=(Math.imul(seed,1664525)+1013904223)>>>0;return seed%n;};
 const alphabet=['a','b','č','😀',' ','\r','\n','"',',',';','\t','\0'];
 for(let i=0;i<600;i++){
  const delimiter=[',',';','\t'][rnd(3)],encoding=['utf-8','utf-16le','utf-16be'][rnd(3)];
  let text='Id'+delimiter+'Name\n';for(let n=rnd(200);n>0;n--)text+=alphabet[rnd(alphabet.length)];
  const limits=i%2?{maxCellChars:2+rnd(25),maxRecordChars:3+rnd(35),maxRows:1+rnd(5),maxPageRows:1+rnd(3)}:{};
  await same(encode(text,encoding),{delimiter,encoding,limits},[1,3,17,65536][rnd(4)]);
 }
});
test('deterministic valid quoted CSV gives identical complete pages at varied boundaries',async()=>{
 for(let i=0;i<160;i++){
  const delimiter=[',',';','\t'][i%3],ending=['\n','\r','\r\n'][i%3];
  const cells=['space  ','č😀','a,b;c\t','a"b',String(i),'=SUM(A1:A2)','',('x'.repeat(i+1))];
  const q=s=>'"'+s.replaceAll('"','""')+'"';
  let text='Id'+delimiter+'Name'+ending;
  for(let n=0;n<12;n++)text+=(n+1)+delimiter+q(cells[(i+n)%cells.length])+ending;
  await same(enc(text),{delimiter,limits:{maxPageRows:1+i%5,maxPageBytes:1024}},[1,7,65536][i%3]);
 }
});
test('early cancellation and late transport failures retain identical backpressure',async()=>{
 const bytes=enc('Id;Name\n1;'+('x'.repeat(10000))+'\n2;next\n3;tail\n');
 for(const width of [7,4096,65536])for(const transport of [{stop:true},{fault:true}]){
  await same(bytes,{limits:{maxPageRows:1}},width,transport);
 }
});
test('late invalid encodings preserve previously emitted events and no completion',async()=>{
 for(const tail of [Uint8Array.of(0xc3),Uint8Array.of(0xc3,0x28),Uint8Array.of(0xff)]){
  const prefix=enc('Id;Name\n1;'+('x'.repeat(2000))+'\n2;');
  const bytes=new Uint8Array(prefix.length+tail.length);bytes.set(prefix);bytes.set(tail,prefix.length);
  for(const width of [1,31,65536])await same(bytes,{limits:{maxPageRows:1}},width);
 }
});
after(()=>console.log('CSV_DIFFERENTIAL_COMPARISONS '+comparisons));
