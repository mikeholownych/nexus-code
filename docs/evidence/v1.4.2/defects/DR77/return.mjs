import fs from "node:fs";
import readline from "node:readline";
const {formatSafeSidecarEvent}=await import(process.env.SIDECAR);
const emit=event=>console.log(JSON.stringify({v:1,...formatSafeSidecarEvent(event)}));
const session=busy=>emit({type:"session.state",workspace:"/w",workspace_name:"w",model:"m",mode:"auto",busy,git:null});
let sent=0;
readline.createInterface({input:process.stdin}).on("line",line=>{
 const {id,type,text}=JSON.parse(line);
 fs.appendFileSync(process.env.FIX+"/writes",JSON.stringify([type,text?.length,text?.slice(-6)])+"\n");
 if(type==="shutdown")process.exit(0);
 if(type==="steer"){
  for(let i=0;i<2;i++)emit({type:"steer.ack",id,text,status:"cancelled",message:"returned"});
  session(false);
  emit({type:"notice",text:"return-complete"});
 }
 if(type==="prompt.submit"&&process.env.REFUSE==="yes"&&!sent++){
  for(const n of ["other",id])emit({type:"error",code:"NO_PROVIDER",id:n,message:"refusal-"+n});
 }
});
emit({type:"hello",protocol:1,pid:process.pid});
session(process.env.REFUSE!=="yes");
