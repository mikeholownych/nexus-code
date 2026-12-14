"""Terminal size x colour-profile matrix against an unpacked installed Linux artifact.

Usage: python3 scripts/tui_installed_matrix.py INSTALL_ROOT   (INSTALL_ROOT holds lib/core/nexus-tui and lib/cli/dist)
Prints JSON: for each profile and size, whether the alternate screen was entered and left, the process exited, text was
drawn and which colour classes appeared. Uses a throwaway HOME and an empty git repository.
"""
import os,pty,sys,time,select,struct,fcntl,termios,re,json,tempfile,subprocess,signal
HERE=os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0,os.path.join(HERE,"..","cli","test","helpers"))
from tui_pty_driver import Screen
I=os.path.abspath(sys.argv[1])
TUI=I+"/lib/core/nexus-tui"; SC=I+"/lib/cli/dist/sidecar.js"
repo=tempfile.mkdtemp(); subprocess.run(["git","init","-q",repo])
SIZES=[(40,10),(80,24),(119,30),(120,24),(160,48),(23,6)]
PROFILES={"rgb":{"TERM":"xterm-256color","COLORTERM":"truecolor"},"indexed":{"TERM":"xterm-256color"},"linux":{"TERM":"linux"},"nocolor":{"TERM":"xterm-256color","NO_COLOR":"1"},"dumb":{"TERM":"dumb"}}
def run(cols,rows,env):
    home=tempfile.mkdtemp()
    e={"PATH":os.environ["PATH"],"HOME":home,"NEXUS_HOME":I,"LANG":"C.UTF-8",**env}
    pid,fd=pty.fork()
    if pid==0:
        os.execve(TUI,[TUI,"--live","--sidecar",SC,"--","-w",repo,"-e","http://127.0.0.1:9","-m","m"],e)
    fcntl.ioctl(fd,termios.TIOCSWINSZ,struct.pack("HHHH",rows,cols,0,0))
    raw=b""; end=time.time()+4
    while time.time()<end:
        r,_,_=select.select([fd],[],[],0.2)
        if r:
            try: raw+=os.read(fd,65536)
            except OSError: break
    os.write(fd,b"\x03"); 
    # fall back to /exit
    t=time.time()+4; alive=True
    while time.time()<t:
        r,_,_=select.select([fd],[],[],0.2)
        if r:
            try: d=os.read(fd,65536); raw+=d
            except OSError: break
        p,_=os.waitpid(pid,os.WNOHANG)
        if p: alive=False; break
    if alive:
        os.write(fd,b"/exit\r"); time.sleep(2)
        p,_=os.waitpid(pid,os.WNOHANG)
        if not p: os.kill(pid,signal.SIGKILL); os.waitpid(pid,0); alive="killed"
        else: alive=False
    txt=raw.decode("utf8","replace")
    scr=Screen(cols,rows); scr.feed(txt)
    screen="\n".join("".join(r).rstrip() for r in scr.grid)
    sgr=set(re.findall(r"\x1b\[([0-9;]*)m",txt))
    kinds={"rgb":any(s.startswith(("38;2","48;2")) or ";2;" in s for s in sgr),"idx":any("38;5" in s or "48;5" in s for s in sgr),"color":any(re.match(r"(3[0-7]|9[0-7]|4[0-7])$",p) for s in sgr for p in s.split(";"))}
    return {"size":f"{cols}x{rows}","alt_enter":"\x1b[?1049h" in txt,"alt_exit":"\x1b[?1049l" in txt,"exited":alive is False,"has_text":bool(screen.strip()),"nexus_word":"Nexus" in txt or "nexus" in screen.lower(),"sgr":kinds,"bytes":len(raw)}
res={}
for pn,pe in PROFILES.items():
    res[pn]=[run(c,r,pe) for c,r in SIZES]
print(json.dumps(res))
