import os,sys,tempfile,pathlib
from tui_diff_driver import DiffSession,has
for mode in ['idle','fail','focus']:
 with tempfile.TemporaryDirectory() as f:
  d=pathlib.Path(f)
  s=DiffSession([sys.argv[1],'--live','--sidecar',sys.argv[2],'--node',sys.argv[3],'--','-w',f],dict(os.environ,TERM='xterm-256color',FIX=f,FAIL='yes' if mode=='fail' else 'no'),160,40,[])
  s.wait_screen(lambda rows:has(rows,'prior-id') and has(rows,'1234 in'),8,'old usage')
  if mode=='focus':s.send('\x02')
  (d/'crash').touch()
  s.wait_screen(lambda rows:has(rows,'restart the agent'),8,'crash')
  s.send('r');s.pump(.8)
  print(mode,'attempt',(d/'count').read_text(),[x.strip() for x in s.color.lines() if '1234 in' in x or 'Evidence' in x or 'history-' in x])
  if (d/'count').read_text()=='1':s.send('\x1b');s.send('r');s.pump(.8)
  if mode!='fail':
   s.send('new\r')
   s.wait_screen(lambda rows:has(rows,'88 in') and has(rows,'fresh-id'),5,'fresh usage')
  s.send('\x03\x03');print(s.wait_exit(5))
