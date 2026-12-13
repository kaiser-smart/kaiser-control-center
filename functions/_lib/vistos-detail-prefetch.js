// Keep at most two detail responses in flight and yield in source order.
// On any failure (including a consumer validation failure), drain every started
// read before the caller can release its entity lease.
export async function* orderedVistosDetails(rows,read,{concurrency=1}={}) {
  const width=Math.max(1,Math.min(2,Math.trunc(concurrency)||1));
  const pending=new Map();let next=0,failed=false;
  const start=()=>{
    while(!failed&&next<rows.length&&pending.size<width){
      const index=next++;
      pending.set(index,Promise.resolve().then(()=>read(rows[index])).then(
        detail=>({ok:true,detail}),error=>{failed=true;return {ok:false,error};}));
    }
  };
  start();
  try{
    for(let index=0;index<rows.length;index++){
      const outcome=await pending.get(index);pending.delete(index);
      if(!outcome.ok)throw outcome.error;
      yield {row:rows[index],detail:outcome.detail};
      start();
    }
  }finally{await Promise.all(pending.values());}
}
