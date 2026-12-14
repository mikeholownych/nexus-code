"""Terminal size x colour-profile matrix against an unpacked installed Linux artifact.

Usage: python3 scripts/tui_installed_matrix.py INSTALL_ROOT   (INSTALL_ROOT holds lib/core/nexus-tui and lib/cli/dist)
Prints JSON: for each profile and size, whether the alternate screen was entered and left, the process exited, text was
drawn and which colour classes appeared. Uses a throwaway HOME and an empty git repository.
"""
import os,pty,sys,time,select,struct,fcntl,termios,re,json,tempfile,subprocess,signal
HERE=os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0,os.path.join(HERE,"..","cli","test","helpers"))
from tui_pty_driver import Screen
I=os.path.abspath(sys.argv[1]) if len(sys.argv)>1 and sys.argv[1]!="--self-test" else ""
TUI=I+"/lib/core/nexus-tui"; SC=I+"/lib/cli/dist/sidecar.js"
def clean_env(home, extra=None):
    return {"PATH":os.environ["PATH"],"HOME":home,"XDG_CONFIG_HOME":home+"/.config","GIT_CONFIG_NOSYSTEM":"1","LANG":"C.UTF-8",**(extra or {})}
def classify_sgr(text):
    """Colour classes from complete SGR operations: 38/48 consume their operands (;5;n or ;2;r;g;b)."""
    kinds={"rgb":False,"idx":False,"color":False}
    for params in re.findall(r"\x1b\[([0-9;]*)m",text):
        p=[int(x) if x.isdigit() else 0 for x in params.split(";")]
        i=0
        while i<len(p):
            n=p[i]
            if n in (38,48) and i+1<len(p) and p[i+1]==2: kinds["rgb"]=True; i+=5
            elif n in (38,48) and i+1<len(p) and p[i+1]==5: kinds["idx"]=True; i+=3
            elif 30<=n<=37 or 40<=n<=47 or 90<=n<=97 or 100<=n<=107: kinds["color"]=True; i+=1
            else: i+=1
    return kinds
if "--self-test" in sys.argv:
    assert classify_sgr("\x1b[38;2;29;33;41m")=={"rgb":True,"idx":False,"color":False}
    assert classify_sgr("\x1b[38;5;2;48;5;0m")=={"rgb":False,"idx":True,"color":False}
    assert classify_sgr("\x1b[31m")=={"rgb":False,"idx":False,"color":True}
    assert classify_sgr("\x1b[0m\x1b[1m")=={"rgb":False,"idx":False,"color":False}
    print("self-test ok"); sys.exit(0)
repo=tempfile.mkdtemp(); home0=tempfile.mkdtemp()
subprocess.run(["git","init","-q",repo],check=True,env=clean_env(home0))
SIZES=[(40,10),(80,24),(119,30),(120,24),(160,48),(23,6)]
PROFILES={"rgb":{"TERM":"xterm-256color","COLORTERM":"truecolor"},"indexed":{"TERM":"xterm-256color"},"linux":{"TERM":"linux"},"nocolor":{"TERM":"xterm-256color","NO_COLOR":"1"},"dumb":{"TERM":"dumb"}}
def run(cols,rows,env):
    home=tempfile.mkdtemp()
    e=clean_env(home,{"NEXUS_HOME":I,**env})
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
    def pump(seconds):
        nonlocal raw
        stop=time.time()+seconds
        while time.time()<stop:
            r,_,_=select.select([fd],[],[],0.1)
            if r:
                try: d=os.read(fd,65536)
                except OSError: return
                if not d: return
                raw+=d
    def exited():
        try: p,_=os.waitpid(pid,os.WNOHANG)
        except ChildProcessError: return True
        return bool(p)
    os.write(fd,b"\x03"); pump(3)
    alive=not exited()
    if alive:
        os.write(fd,b"/exit\r"); pump(3)
        alive=not exited()
    if alive:
        os.kill(pid,signal.SIGKILL); os.waitpid(pid,0)
    pump(0.5)  # bytes written while the TUI restored the terminal
    alive = bool(alive)
    txt=raw.decode("utf8","replace")
    scr=Screen(cols,rows); scr.feed(txt)
    screen="\n".join("".join(r).rstrip() for r in scr.grid)
    kinds=classify_sgr(txt)
    return {"PATH":os.environ["PATH"],"HOME":home,"XDG_CONFIG_HOME":home+"/.config","GIT_CONFIG_NOSYSTEM":"1","LANG":"C.UTF-8",**(extra or {})}
def classify_sgr(text):
    """Colour classes from complete SGR operations: 38/48 consume their operands (;5;n or ;2;r;g;b)."""
    kinds={"rgb":False,"idx":False,"color":False}
    for params in re.findall(r"\x1b\[([0-9;]*)m",text):
        p=[int(x) if x.isdigit() else 0 for x in params.split(";")]
        i=0
        while i<len(p):
            n=p[i]
            if n in (38,48) and i+1<len(p) and p[i+1]==2: kinds["rgb"]=True; i+=5
            elif n in (38,48) and i+1<len(p) and p[i+1]==5: kinds["idx"]=True; i+=3
            elif 30<=n<=37 or 40<=n<=47 or 90<=n<=97 or 100<=n<=107: kinds["color"]=True; i+=1
            else: i+=1
    return kinds
if "--self-test" in sys.argv:
    assert classify_sgr("\x1b[38;2;29;33;41m")=={"rgb":True,"idx":False,"color":False}
    assert classify_sgr("\x1b[38;5;2;48;5;0m")=={"rgb":False,"idx":True,"color":False}
    assert classify_sgr("\x1b[31m")=={"rgb":False,"idx":False,"color":True}
    assert classify_sgr("\x1b[0m\x1b[1m")=={"rgb":False,"idx":False,"color":False}
    print("self-test ok"); sys.exit(0)
repo=tempfile.mkdtemp(); home0=tempfile.mkdtemp()
subprocess.run(["git","init","-q",repo],check=True,env=clean_env(home0))
SIZES=[(40,10),(80,24),(119,30),(120,24),(160,48),(23,6)]
PROFILES={"rgb":{"TERM":"xterm-256color","COLORTERM":"truecolor"},"indexed":{"TERM":"xterm-256color"},"linux":{"TERM":"linux"},"nocolor":{"TERM":"xterm-256color","NO_COLOR":"1"},"dumb":{"TERM":"dumb"}}
def run(cols,rows,env):
    home=tempfile.mkdtemp()
    e=clean_env(home,{"NEXUS_HOME":I,**env})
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
    def pump(seconds):
        nonlocal raw
        stop=time.time()+seconds
        while time.time()<stop:
            r,_,_=select.select([fd],[],[],0.1)
            if r:
                try: d=os.read(fd,65536)
                except OSError: return
                if not d: return
                raw+=d
    def exited():
        try: p,_=os.waitpid(pid,os.WNOHANG)
        except ChildProcessError: return True
        return bool(p)
    os.write(fd,b"\x03"); pump(3)
    alive=not exited()
    if alive:
        os.write(fd,b"/exit\r"); pump(3)
        alive=not exited()
    if alive:
        os.kill(pid,signal.SIGKILL); os.waitpid(pid,0)
    pump(0.5)  # bytes written while the TUI restored the terminal
    alive = bool(alive)
    txt=raw.decode("utf8","replace")
    scr=Screen(cols,rows); scr.feed(txt)
    screen="\n".join("".join(r).rstrip() for r in scr.grid)
    sgr=set(re.findall(r"\x1b\[([0-9;]*)m",txt))
    kinds={"rgb":any(s.startswith(("38;2","48;2")) or ";2;" in s for s in sgr),"idx":any("38;5" in s or "48;5" in s for s in sgr),"color":any(re.match(r"(3[0-7]|9[0-7]|4[0-7])$",p) for s in sgr for p in s.split(";"))}
    return {"size":f"{cols}x{rows}","alt_enter":"\x1b[?1049h" in txt,"alt_exit":"\x1b[?1049l" in txt,"exited":not alive,"has_text":bool(screen.strip()),"nexus_word":"Nexus" in txt or "nexus" in screen.lower(),"sgr":kinds,"bytes":len(raw)}
res={}
for pn,pe in PROFILES.items():
    res[pn]=[run(c,r,pe) for c,r in SIZES]
print(json.dumps(res))
