from pathlib import Path
import tempfile,subprocess,json,sys
with tempfile.TemporaryDirectory() as tmp:
 root=Path(tmp)
 (root/'api.ts').write_text("""/*\x20
export function hidden() {}
*/
const value = \x60
export function hidden() {}
\x60;
/** Public entry */
export default async function fetchData() {}
export type Label = string
export function after() {}
/** First
 * second */
export async function another() {}
""")
 (root/'scope.py').write_text("""class Owner:
    async def run(self):
        pass
    class Inner:
        def run(self): pass
class Next:
    def run(self): pass
def top(): pass
""")
 for tool,args in [('search_symbols',{}),('search_symbols',{'query':'fetch'}),('cst_symbols',{'path':'api.ts'}),('cst_symbols',{'path':'.','query':'run'}),('outline_file',{'path':'api.ts'})]:
  x=json.loads(subprocess.check_output([sys.argv[1],'-w',tmp,'call','-t',tool,'-a',json.dumps(args)]))
  if 'outline' in x:print(x['outline'])
  else: print(tool,[(s.get('symbol',s.get('name')),s.get('line_number',s.get('start_line')),s.get('end_line'),s.get('scope'),s.get('doc_comment')) for s in x['symbols']])
