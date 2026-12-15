// Bounded, non-DOM XML 1.0 subset. No DTD, external entities or processing.
const XML_NS='http://www.w3.org/XML/1998/namespace';
const QNAME=/^[A-Za-z_][A-Za-z0-9_.-]*(?::[A-Za-z_][A-Za-z0-9_.-]*)?$/;
export function* xlsxXml(bytes,limits,fail){
 let xml;try{xml=new TextDecoder('utf-8',{fatal:true}).decode(bytes);}catch{fail('xml_encoding_invalid');}
 xml=xml.replace(/\r\n?/g,'\n');
 if(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]/.test(xml))fail('xml_character_invalid');
 const stack=[];let at=0,roots=0,nodes=0;
 const error=()=>fail('xml_invalid',{xmlOffset:at});
 function entities(s,attribute=false){
  if(attribute)s=s.replace(/[\n\t]/g,' ');
  return s.replace(/&([^;]*);|&/g,(all,name)=>{
   if(name===undefined)error();
   const known={amp:'&',lt:'<',gt:'>',quot:'"',apos:"'"};if(Object.hasOwn(known,name))return known[name];
   if(!/^#(?:[0-9]+|x[0-9a-fA-F]+)$/.test(name))error();
   const n=name[1]==='x'?parseInt(name.slice(2),16):Number(name.slice(1));
   if(!Number.isInteger(n)||!(n===9||n===10||n===13||n>=32&&n<=0xd7ff||n>=0xe000&&n<=0xfffd||n>=0x10000&&n<=0x10ffff))error();
   return String.fromCodePoint(n);
  });
 }
 function attributes(text){
  const out=[];let pos=0;
  while(pos<text.length){
   const white=/^[ \t\n]+/.exec(text.slice(pos));if(!white)error();pos+=white[0].length;if(pos===text.length)break;
   const m=/^([A-Za-z_][A-Za-z0-9_.:-]*)[ \t\n]*=[ \t\n]*(?:"([^"<]*)"|'([^'<]*)')/.exec(text.slice(pos));
   if(!m||!QNAME.test(m[1]))error();
   const value=entities(m[2]??m[3],true);if(value.length>limits.maxXmlTextChars||out.length>=64)fail('xml_token_limit');
   out.push([m[1],value]);pos+=m[0].length;
  }
  if(new Set(out.map(x=>x[0])).size!==out.length)error();return out;
 }
 const currentPath=()=>stack.map(x=>x.local).join('/');
 function text(value,cdata=false){
  if(!stack.length){if(/[^ \t\n]/.test(value))error();return null;}
  if(value.length>limits.maxXmlTextChars)fail('xml_token_limit');
  return {type:'text',value:cdata?value:entities(value),path:currentPath(),depth:stack.length,uri:stack.at(-1).uri};
 }
 while(at<xml.length){
  if(xml[at]!=='<'){
   const end=xml.indexOf('<',at),stop=end<0?xml.length:end,s=xml.slice(at,stop);if(s.includes(']]>'))error();
   const event=text(s);if(event)yield event;at=stop;continue;
  }
  if(xml.startsWith('<!--',at)){
   const end=xml.indexOf('-->',at+4);if(end<0||xml.slice(at+4,end).includes('--')||xml.slice(at+4,end).endsWith('-'))error();at=end+3;continue;
  }
  if(xml.startsWith('<![CDATA[',at)){
   const end=xml.indexOf(']]>',at+9);if(end<0||!stack.length)error();
   yield text(xml.slice(at+9,end),true);at=end+3;continue;
  }
  if(xml.startsWith('<?',at)){
   const end=xml.indexOf('?>',at+2);if(at!==0||end<0||!/^<\?xml[ \t\n]/.test(xml.slice(at,end)))fail('xml_instruction_unsupported');
   const a=attributes(xml.slice(at+5,end)),m=Object.fromEntries(a);
   if(a[0]?.[0]!=='version'||a.findIndex(([k])=>k==='standalone')!==-1&&a.at(-1)[0]!=='standalone'||m.version!=='1.0'||m.encoding&&m.encoding.toLowerCase()!=='utf-8'||m.standalone&&!['yes','no'].includes(m.standalone)
    ||a.some(([k])=>!['version','encoding','standalone'].includes(k)))fail('xml_encoding_unsupported');
   at=end+2;continue;
  }
  if(xml.startsWith('<!',at))fail('xml_declaration_unsupported');
  if(xml.startsWith('</',at)){
   const end=xml.indexOf('>',at+2);if(end<0)error();const closing=/^([A-Za-z_][A-Za-z0-9_.:-]*)[ \t\n]*$/.exec(xml.slice(at+2,end));const q=closing?.[1],node=stack.at(-1);
   if(!q||!QNAME.test(q)||!node||node.q!==q)error();
   yield {type:'end',name:node.local,uri:node.uri,path:currentPath(),depth:stack.length,attributes:node.attributes};
   stack.pop();at=end+1;continue;
  }
  let end=at+1,quote=null;
  for(;end<xml.length;end++){const c=xml[end];if(quote){if(c===quote)quote=null;}else if(c==='"'||c==="'")quote=c;else if(c==='>')break;}
  if(end===xml.length||end-at>limits.maxXmlTextChars)error();
  let inside=xml.slice(at+1,end),self=false;if(inside.endsWith('/')){self=true;inside=inside.slice(0,-1);}
  const m=/^([A-Za-z_][A-Za-z0-9_.:-]*)/.exec(inside);if(!m||!QNAME.test(m[1]))error();
  const q=m[1],a=attributes(inside.slice(q.length)),ns={...(stack.at(-1)?.ns||{xml:XML_NS})};
  for(const [key,value] of a)if(key==='xmlns'||key.startsWith('xmlns:')){
   const prefix=key==='xmlns'?'':key.slice(6);
   if(prefix==='xmlns'||prefix==='xml'&&value!==XML_NS||prefix!=='xml'&&value===XML_NS||value==='http://www.w3.org/2000/xmlns/'||prefix!==''&&!value)error();ns[prefix]=value;
  }
  const expand=(qname,isAttribute=false)=>{
   const parts=qname.split(':'),prefix=parts.length===2?parts[0]:'',local=parts.at(-1);
   const uri=prefix?ns[prefix]:isAttribute?'':ns['']||'';if(prefix&&!uri)error();return {uri,local};
  };
  const named=expand(q),attrs=Object.create(null);
  for(const [key,value] of a)if(key!=='xmlns'&&!key.startsWith('xmlns:')){
   const name=expand(key,true),expanded=name.uri+'|'+name.local;if(Object.hasOwn(attrs,expanded))error();attrs[expanded]=value;
  }
  if(!stack.length&&++roots!==1)error();
  if(++nodes>limits.maxXmlNodes||stack.length>=limits.maxXmlDepth)fail('xml_structure_limit');
  const node={q,...named,ns,attributes:attrs};stack.push(node);
  yield {type:'start',name:node.local,uri:node.uri,path:currentPath(),depth:stack.length,attributes:attrs};
  if(self){yield {type:'end',name:node.local,uri:node.uri,path:currentPath(),depth:stack.length,attributes:attrs};stack.pop();}
  at=end+1;
 }
 if(stack.length||roots!==1)error();
}
