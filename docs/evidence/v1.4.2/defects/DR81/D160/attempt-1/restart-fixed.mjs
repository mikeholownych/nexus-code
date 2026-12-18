import fs from "node:fs";
import readline from "node:readline";
const marker=process.env.FIX+"/count";
const n=fs.existsSync(marker)?Number(fs.readFileSync(marker))+1:1;
fs.writeFileSync(marker,String(n));
const emit=event=>console.log(JSON.stringify({v:1,...event}));
if(n===2&&process.env.FAIL==="yes") process.exit(9);
emit({type:"hello",protocol:1,pid:process.pid});
emit({type:"session.state",workspace:"/w",workspace_name:"w",model:"model"+n,mode:"auto",busy:false,git:null});
const result=(id,inputTokens,outputTokens)=>emit({type:'turn.result',turn_id:'t1',heading:'Done',line:'history-'+id,turn:{execution:'COMPLETED',outcome:n===1?'VERIFIED':'NOT_REQUIRED'},receipt_id:id,usage:{inputTokens,outputTokens}});
if(n===1){
 result("prior-id",1234,567);
 const timer=setInterval(()=>{if(fs.existsSync(process.env.FIX+"/crash")){clearInterval(timer);process.exit(4)}},25);
}
readline.createInterface({input:process.stdin}).on("line",line=>{
 const msg=JSON.parse(line);
 if(msg.type==="prompt.submit"){
 result("fresh-id",88,22);
 emit({type:"session.state",workspace:"/w",workspace_name:"w",model:"m",mode:"auto",busy:false,git:null});
 }
 if(msg.type==="shutdown")process.exit(0);
});
