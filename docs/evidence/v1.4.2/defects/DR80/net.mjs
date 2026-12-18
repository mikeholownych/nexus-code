import fs from "node:fs";
import readline from "node:readline";
const emit = event => console.log(JSON.stringify({v:1, ...event}));
const mode = process.env.FIX_MODE;
const row = path => ({path,added:1,removed:1});
const file = path => ({
  ...row(path), status:"modified", ownership:"session", hunks:1, reviewed:false, revertible:true,
  diff:"--- a/"+path+"\n+++ b/"+path+"\n@@ -1 +1 @@\n-before\n+net-"+path+"\n",
});
readline.createInterface({input:process.stdin}).on("line", line => {
  const msg = JSON.parse(line);
  fs.appendFileSync(process.env.HOME+"/writes", line+"\n");
  if (msg.type === "shutdown") process.exit(0);
  if (msg.type !== "slash") return;
  const files = mode === "gone" ? [file("other.ts")] : [file("other.ts"),file("wanted.ts")];
  emit({type:"slash.result", id:msg.id, command:"diff",success:true,output:JSON.stringify({
    version:1, scope:"session", sessionId:"s1", workspace:"/w", freshness:"final",
    summary:{fileCount:files.length,sessionOwnedCount:files.length,externalCount:0,reviewedCount:0,
      conflictCount:0,added:files.length,removed:files.length},
    files,requirements:[],validation:{verdict:"UNVERIFIED",staleAfterEdit:false},errors:[],
  })});
});
emit({type:"hello",protocol:1,pid:process.pid});
if (mode !== "restore") {
  for (const [evidence,path] of [["e1","wanted.ts"],["e2","other.ts"],["e3","wanted.ts"]]) {
    emit({type:"file.diff",turn_id:"t1",call_id:evidence,evidence,path,kind:"modified",added:1,removed:1,
      preview:"-before\n+edit",truncated:true,total_lines:100});
  }
}
emit({type:"session.state",workspace:"/w",workspace_name:"w",session:"s1",model:"m",mode:"auto",busy:false,git:null,
  session_files:{total:2,added:2,removed:2,files:[row("wanted.ts"),row("other.ts")]}});
