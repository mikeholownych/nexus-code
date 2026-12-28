import os,sys,tempfile,pathlib,json
from tui_diff_driver import DiffSession,has
for prefix,body,expand in [('', '\U000f0001\nabc',True),('/exit ','one\ntwo',False),('/commit ','one\ntwo',False),('','/exit\none',False)]:
 with tempfile.TemporaryDirectory() as f:
  d=pathlib.Path(f)
  s=DiffSession([sys.argv[1],'--live','--sidecar',sys.argv[2],'--node',sys.argv[3],'--','-w',f],dict(os.environ,TERM='xterm-256color',FIX=f),110,35,[])
  s.wait_text("enter send",10)
  if prefix:s.send(prefix)
  s.send('\x1b[200~'+body+'\x1b[201~')
  s.wait_screen(lambda rows:has(rows,'Pasted text'),5,'buffer')
  if expand:s.send('\x18')
  s.send('\r')
  if not (d/'writes').exists() or 'shutdown' not in (d/'writes').read_text():s.send('\x03\x03')
  code = s.wait_exit(4)
  writes = d / 'writes'
  print(prefix, code, ascii(writes.read_text()) if writes.exists() else 'NO SIDECAR WRITES')
