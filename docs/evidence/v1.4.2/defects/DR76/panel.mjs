import fs from "node:fs";
import readline from "node:readline";
readline.createInterface({input:process.stdin}).on("line", line => {
 fs.appendFileSync(process.env.FIX+"/writes",line+"\n");
 if(JSON.parse(line).type==="shutdown") process.exit(0);
});
const emit=event=>console.log(JSON.stringify({v:1,...event}));
emit({type:"hello",protocol:1,pid:process.pid});
emit({type:"session.state",workspace:"/w",workspace_name:"w",model:"m",mode:"auto",busy:process.env.BUSY==="yes",git:null});
