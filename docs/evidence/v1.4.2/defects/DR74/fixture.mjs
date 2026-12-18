import fs from "node:fs";
import readline from "node:readline";
const dir=process.env.FIX, scenario=process.env.SCENARIO;
const prior=fs.existsSync(dir+"/started");
const log=(x)=>fs.appendFileSync(dir+"/trace",JSON.stringify(x)+"\n");
const emit=(event)=>{log(event.type);console.log(JSON.stringify({v:1,...event}));};
log(process.argv.slice(2));
fs.writeFileSync(dir+"/started","");
readline.createInterface({input:process.stdin}).on("line",s=>{
  const m=JSON.parse(s);log([m.type,m.text]);
  if (m.type==="shutdown") process.exit(0);
  if (scenario==="restart" && !prior && m.type==="prompt.submit") process.exit(4);
});
const hello=()=>emit({type:"hello",protocol:1,pid:process.pid});
const state=()=>emit({type:"session.state",workspace:scenario==="root"?"/":"/w",workspace_name:scenario==="root"?"":"w",model:"m",mode:"auto",git:null,busy:false});
if(prior) {setTimeout(hello,800);setTimeout(state,1500);}
else {hello(); setTimeout(state,scenario==="root"?1200:0);}
