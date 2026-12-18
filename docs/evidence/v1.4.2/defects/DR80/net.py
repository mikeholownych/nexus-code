import os,sys,tempfile,pathlib
from tui_diff_driver import DiffSession,has
for mode in ['restore','edits','gone']:
 with tempfile.TemporaryDirectory() as f:
  d=pathlib.Path(f)
  s=DiffSession([sys.argv[1],'--live','--sidecar',sys.argv[2],'--node',sys.argv[3],'--','-w',f],dict(os.environ,HOME=f,TERM='xterm-256color',FIX_MODE=mode),140,35,[])
  s.wait_screen(lambda rows:has(rows,'wanted.ts') and has(rows,'enter send'),8,'session files')
  s.send('\x02');s.send('\r')
  s.pump(.4)
  print(mode,[x.strip() for x in s.color.lines() if 'net-' in x or 'unavailable' in x or 'operation only' in x or 'no longer' in x])
  s.send('\x1b');s.send('\x1b');s.send('\x03\x03')
  print(s.wait_exit(4),(d/'writes').read_text())
