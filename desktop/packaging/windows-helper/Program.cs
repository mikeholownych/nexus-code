using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Text;

// A job owns every descendant. AppContainer has no network capabilities.
// The workspace must already grant the container SID the intended access.
static class Program
{
    [StructLayout(LayoutKind.Sequential)] struct Startup { public int cb; public IntPtr reserved, desktop, title; public int x,y,xSize,ySize,xChars,yChars,fill,flags; public short show,reservedSize; public IntPtr reservedPtr, stdin, stdout, stderr; }
    [StructLayout(LayoutKind.Sequential)] struct StartupEx { public Startup startup; public IntPtr attributes; }
    [StructLayout(LayoutKind.Sequential)] struct ProcessInfo { public IntPtr process, thread; public int pid, tid; }
    [StructLayout(LayoutKind.Sequential)] struct Capabilities { public IntPtr sid, capabilities; public int count, reserved; }
    [StructLayout(LayoutKind.Sequential)] struct BasicLimits { public long processTime, jobTime; public uint flags; public UIntPtr min, max; public uint active; public UIntPtr affinity; public uint priority, scheduling; }
    [StructLayout(LayoutKind.Sequential)] struct IoCounters { public ulong readOps, writeOps, otherOps, readBytes, writeBytes, otherBytes; }
    [StructLayout(LayoutKind.Sequential)] struct ExtendedLimits { public BasicLimits basic; public IoCounters io; public UIntPtr processMemory, jobMemory, peakProcess, peakJob; }
    [DllImport("kernel32.dll", SetLastError=true)] static extern IntPtr CreateJobObject(IntPtr attrs, string? name);
    [DllImport("kernel32.dll", SetLastError=true)] static extern bool SetInformationJobObject(IntPtr job, int info, ref ExtendedLimits limits, int size);
    [DllImport("kernel32.dll", SetLastError=true)] static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
    [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)] static extern bool CreateProcessW(string app, StringBuilder cmd, IntPtr pa, IntPtr ta, bool inherit, uint flags, IntPtr env, string? cwd, ref StartupEx startup, out ProcessInfo info);
    [DllImport("kernel32.dll", SetLastError=true)] static extern uint ResumeThread(IntPtr thread);
    [DllImport("kernel32.dll")] static extern bool TerminateProcess(IntPtr process, uint code);
    [DllImport("kernel32.dll")] static extern uint WaitForSingleObject(IntPtr handle, uint ms);
    [DllImport("kernel32.dll")] static extern bool GetExitCodeProcess(IntPtr process, out uint code);
    [DllImport("kernel32.dll")] static extern IntPtr GetStdHandle(int id);
    [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr handle);
    [DllImport("kernel32.dll")] static extern IntPtr OpenProcess(uint access, bool inherit, int pid);
    [DllImport("kernel32.dll", SetLastError=true)] static extern bool InitializeProcThreadAttributeList(IntPtr list, int count, int flags, ref IntPtr size);
    [DllImport("kernel32.dll", SetLastError=true)] static extern bool UpdateProcThreadAttribute(IntPtr list, uint flags, IntPtr attr, IntPtr value, IntPtr size, IntPtr previous, IntPtr returned);
    [DllImport("kernel32.dll")] static extern void DeleteProcThreadAttributeList(IntPtr list);
    [DllImport("userenv.dll", CharSet=CharSet.Unicode)] static extern int CreateAppContainerProfile(string name, string display, string description, IntPtr caps, int count, out IntPtr sid);
    [DllImport("userenv.dll", CharSet=CharSet.Unicode)] static extern int DeriveAppContainerSidFromAppContainerName(string name, out IntPtr sid);
    [DllImport("advapi32.dll")] static extern IntPtr FreeSid(IntPtr sid);
    static void Check(bool ok) { if (!ok) throw new Win32Exception(Marshal.GetLastWin32Error()); }
    static string Quote(string s)
    {
        var b = new StringBuilder("\"");
        int slashes = 0;
        foreach (char c in s) {
            if (c == '\\') { slashes++; continue; }
            if (c == '"') b.Append('\\', slashes * 2 + 1);
            else b.Append('\\', slashes);
            slashes = 0; b.Append(c);
        }
        return b.Append('\\', slashes * 2).Append('"').ToString();
    }
    static int Main(string[] args)
    {
        IntPtr job = IntPtr.Zero, sid = IntPtr.Zero, attrs = IntPtr.Zero, cap = IntPtr.Zero;
        ProcessInfo child = default;
        try {
            bool sandbox = args.Length > 0 && args[0] == "--appcontainer";
            bool pty = args.Length > 0 && args[0] == "--pty-job";
            int separator = Array.IndexOf(args, "--");
            if (separator < 1 || separator + 1 >= args.Length) return 2;
            if (args[0] != "--job" && !sandbox && !pty) return 2;
            int parentIndex = Array.IndexOf(args, "--parent");
            if (parentIndex >= 0 && parentIndex + 1 < separator && int.TryParse(args[parentIndex + 1], out int pid)) {
                IntPtr parent = OpenProcess(0x100000, false, pid);
                if (parent == IntPtr.Zero) return 3;
                new Thread(() => { WaitForSingleObject(parent, 0xffffffff); CloseHandle(parent); Environment.Exit(3); }) { IsBackground = true }.Start();
            }
            job = CreateJobObject(IntPtr.Zero, null); Check(job != IntPtr.Zero);
            var limits = new ExtendedLimits(); limits.basic.flags = 0x2000; // KILL_ON_JOB_CLOSE
            Check(SetInformationJobObject(job, 9, ref limits, Marshal.SizeOf<ExtendedLimits>()));
            var startup = new StartupEx();
            startup.startup.cb = Marshal.SizeOf<StartupEx>();
            startup.startup.flags = 0x100;
            startup.startup.stdin = GetStdHandle(-10); startup.startup.stdout = GetStdHandle(-11); startup.startup.stderr = GetStdHandle(-12);
            // A PTY child must inherit the console attached to this helper.
            uint flags = 0x4 | 0x80000 | (pty ? 0u : 0x08000000u);
            if (sandbox) {
                const string name = "NexusDesktopSandbox";
                int hr = CreateAppContainerProfile(name, name, "Nexus Desktop execution sandbox", IntPtr.Zero, 0, out sid);
                if (hr == unchecked((int)0x800700b7)) hr = DeriveAppContainerSidFromAppContainerName(name, out sid);
                if (hr < 0 || sid == IntPtr.Zero) throw new InvalidOperationException("AppContainer unavailable");
                IntPtr size = IntPtr.Zero;
                InitializeProcThreadAttributeList(IntPtr.Zero, 1, 0, ref size);
                attrs = Marshal.AllocHGlobal(size);
                Check(InitializeProcThreadAttributeList(attrs, 1, 0, ref size));
                var capabilities = new Capabilities { sid = sid };
                cap = Marshal.AllocHGlobal(Marshal.SizeOf<Capabilities>());
                Marshal.StructureToPtr(capabilities, cap, false);
                Check(UpdateProcThreadAttribute(attrs, 0, (IntPtr)0x20009, cap, (IntPtr)Marshal.SizeOf<Capabilities>(), IntPtr.Zero, IntPtr.Zero));
                startup.attributes = attrs;
            } else { startup.startup.cb = Marshal.SizeOf<Startup>(); flags &= ~0x80000u; }
            string executable = args[separator + 1];
            var cmd = new StringBuilder(string.Join(" ", args.Skip(separator + 1).Select(Quote)));
            Check(CreateProcessW(executable, cmd, IntPtr.Zero, IntPtr.Zero, true, flags, IntPtr.Zero, null, ref startup, out child));
            Check(AssignProcessToJobObject(job, child.process));
            Check(ResumeThread(child.thread) != 0xffffffff);
            WaitForSingleObject(child.process, 0xffffffff);
            Check(GetExitCodeProcess(child.process, out uint exit));
            return unchecked((int)exit);
        } catch { if (child.process != IntPtr.Zero) TerminateProcess(child.process, 1); return 1; }
        finally {
            if (child.thread != IntPtr.Zero) CloseHandle(child.thread);
            if (child.process != IntPtr.Zero) CloseHandle(child.process);
            if (job != IntPtr.Zero) CloseHandle(job);
            if (attrs != IntPtr.Zero) { DeleteProcThreadAttributeList(attrs); Marshal.FreeHGlobal(attrs); }
            if (cap != IntPtr.Zero) Marshal.FreeHGlobal(cap);
            if (sid != IntPtr.Zero) FreeSid(sid);
        }
    }
}
