import os,sys,tempfile,pathlib,json
from tui_diff_driver import DiffSession,has
for n in [65000,63000,0]:
 with tempfile.TemporaryDirectory() as f:
  d=pathlib.Path(f)
  s=DiffSession([sys.argv[1],'--live','--sidecar',sys.argv[2],'--node',sys.argv[3],'--','-w',f],dict(os.environ,TERM='xterm-256color',FIX=f,REFUSE='no' if n else 'yes'),140,35,[])
  s.wait_screen(lambda rows:has(rows,'Inspector'),10,'startup')
  body='x'*n+'END' if n else 'one\ntwo'
  s.send('\x1b[200~'+body+'\x1b[201~')
  s.wait_screen(lambda rows:has(rows,'Pasted text'),5,'buffer')
  s.send('\r')
  s.wait_screen(lambda rows:has(rows,'return-complete' if n else 'refusal-t1'),8,'idle')
  s.pump(.3)
  s.send('\r')
  s.send('\x03\x03\x03')
  print(n,s.wait_exit(5),(d/'writes').read_text())
