import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

export type SeccompArchitecture = "x86_64" | "aarch64";
export interface SeccompRule { name: string; number: number; errno: number; }

const ARCH: Record<SeccompArchitecture, number> = { x86_64: 0xc000003e, aarch64: 0xc00000b7 };
const EPERM = 1;
const ENOSYS = 38;
// Keep these explicit per ABI: several legacy syscall numbers differ between x86_64 and arm64.
const COMMON = [
  ["mount", 165, EPERM], ["umount2", 166, EPERM], ["pivot_root", 155, EPERM], ["chroot", 161, EPERM],
  ["ptrace", 101, EPERM], ["process_vm_readv", 310, EPERM], ["process_vm_writev", 311, EPERM],
  ["kexec_load", 246, EPERM], ["init_module", 175, EPERM], ["delete_module", 176, EPERM],
  ["reboot", 169, EPERM], ["swapon", 167, EPERM], ["swapoff", 168, EPERM], ["acct", 163, EPERM],
  ["add_key", 217, EPERM], ["request_key", 218, EPERM], ["keyctl", 219, EPERM],
  ["bpf", 321, EPERM], ["perf_event_open", 298, EPERM], ["userfaultfd", 323, EPERM],
  ["open_by_handle_at", 304, EPERM], ["name_to_handle_at", 303, EPERM], ["setns", 308, EPERM], ["unshare", 272, EPERM],
  ["io_uring_setup", 425, ENOSYS], ["io_uring_enter", 426, EPERM], ["io_uring_register", 427, EPERM],
  // The new mount API shares one syscall number per call on every supported ABI. A namespace-less process cannot use
  // it, but a child from clone(CLONE_NEWUSER) holds full capabilities, so deny it as defence in depth.
  ["open_tree", 428, EPERM], ["move_mount", 429, EPERM], ["fsopen", 430, EPERM], ["fsconfig", 431, EPERM],
  ["fsmount", 432, EPERM], ["fspick", 433, EPERM], ["mount_setattr", 442, EPERM],
  // clone stays allowed so worker runtimes can create threads and ordinary child processes, but compileSeccompFilter
  // rejects namespace flags (see CLONE_NAMESPACE_FLAGS). clone3 is unconditional ENOSYS because classic seccomp cannot
  // inspect its pointed-to flags structure; libc falls back to clone.
  ["pidfd_getfd", 438, EPERM], ["clone3", 435, ENOSYS],
] as const;
// clone(2) flags that create a namespace: NEWNS, NEWCGROUP, NEWUTS, NEWIPC, NEWUSER, NEWPID, NEWNET, NEWTIME.
// unshare and setns are already denied; without this check clone(CLONE_NEWUSER) reaches the same capabilities.
export const CLONE_NAMESPACE_FLAGS = 0x00020000 | 0x02000000 | 0x04000000 | 0x08000000 | 0x10000000 | 0x20000000 | 0x40000000 | 0x00000080;
const CLONE_SYSCALL: Record<SeccompArchitecture, number> = { x86_64: 56, aarch64: 220 };
const ARM64_OVERRIDES: Record<string, number> = {
  mount: 40, umount2: 39, pivot_root: 41, chroot: 51, ptrace: 117,
  process_vm_readv: 270, process_vm_writev: 271, kexec_load: 104, init_module: 105, delete_module: 106,
  reboot: 142, swapon: 224, swapoff: 225, acct: 89, add_key: 217, request_key: 218, keyctl: 219,
  bpf: 280, perf_event_open: 241, userfaultfd: 282, open_by_handle_at: 265, name_to_handle_at: 264,
  setns: 268, unshare: 97,
};
const X86_64_OVERRIDES: Record<string, number> = { add_key: 248, request_key: 249, keyctl: 250 };
export function seccompRulesForArchitecture(architecture: SeccompArchitecture): SeccompRule[] {
  if (architecture !== "x86_64" && architecture !== "aarch64") throw new Error(`unsupported architecture: ${String(architecture)}`);
  return COMMON.map(([name, number, errno]) => ({
    name,
    number: architecture === "aarch64" ? (ARM64_OVERRIDES[name] ?? number) : (X86_64_OVERRIDES[name] ?? number),
    errno,
  }));
}

// struct sock_filter: u16 code, u8 jt, u8 jf, u32 k. Linux hosts supported here are little-endian.
function instruction(code: number, jt: number, jf: number, k: number): Buffer {
  const out = Buffer.alloc(8); out.writeUInt16LE(code, 0); out[2] = jt; out[3] = jf; out.writeUInt32LE(k >>> 0, 4); return out;
}
export function compileSeccompFilter(architecture: SeccompArchitecture): Buffer {
  const arch = ARCH[architecture];
  if (!arch) throw new Error(`unsupported architecture: ${String(architecture)}`);
  const instructions: Buffer[] = [
    instruction(0x20, 0, 0, 4), // BPF_LD | BPF_W | BPF_ABS, seccomp_data.arch
    instruction(0x15, 1, 0, arch), // BPF_JMP | BPF_JEQ | BPF_K
    instruction(0x06, 0, 0, 0x80000000), // RET KILL_PROCESS on an unexpected ABI
  ];
  if (architecture === "x86_64") {
    instructions.push(instruction(0x20, 0, 0, 0)); // syscall number
    instructions.push(instruction(0x45, 0, 1, 0x40000000)); // x32 ABI has separate syscall numbers: kill, do not bypass
    instructions.push(instruction(0x06, 0, 0, 0x80000000));
  }
  instructions.push(instruction(0x20, 0, 0, 0));
  // clone(flags, ...): flags is the first argument, seccomp_data.args[0] (low 32 bits, little endian) at offset 16.
  instructions.push(instruction(0x15, 0, 3, CLONE_SYSCALL[architecture])); // not clone: skip to the table
  instructions.push(instruction(0x20, 0, 0, 16));
  instructions.push(instruction(0x45, 0, 1, CLONE_NAMESPACE_FLAGS)); // BPF_JSET: no namespace flag: skip the deny
  instructions.push(instruction(0x06, 0, 0, 0x00050000 | EPERM));
  instructions.push(instruction(0x20, 0, 0, 0)); // reload the syscall number for the table
  for (const rule of seccompRulesForArchitecture(architecture)) {
    instructions.push(instruction(0x15, 0, 1, rule.number));
    instructions.push(instruction(0x06, 0, 0, 0x00050000 | rule.errno)); // RET ERRNO | errno
  }
  instructions.push(instruction(0x06, 0, 0, 0x7fff0000)); // RET ALLOW
  return Buffer.concat(instructions);
}

export interface SeccompFilterFd { fd: number; size: number; close(): void; }
export function createSeccompFilterFd(architecture: SeccompArchitecture, dependencies: { compile?: (arch: SeccompArchitecture) => Buffer; createTempDirectory?: () => string } = {}): SeccompFilterFd {
  const bytes = (dependencies.compile ?? compileSeccompFilter)(architecture);
  if (!Buffer.isBuffer(bytes) || bytes.length === 0 || bytes.length % 8 !== 0) throw new Error("invalid seccomp filter bytecode");
  const directory = (dependencies.createTempDirectory ?? (() => fs.mkdtempSync(path.join(os.tmpdir(), "nexus-seccomp-"))))();
  const file = path.join(directory, "filter");
  let fd: number | undefined;
  try {
    fd = fs.openSync(file, fs.constants.O_RDWR | fs.constants.O_CREAT | fs.constants.O_EXCL, 0o600);
    fs.writeFileSync(fd, bytes);
    fs.fsyncSync(fd);
    fs.unlinkSync(file);
    fs.rmdirSync(directory);
    const readFd = fs.openSync(`/proc/self/fd/${fd}`, fs.constants.O_RDONLY);
    fs.closeSync(fd);
    fd = readFd;
    return { fd, size: bytes.length, close: () => { if (fd !== undefined) { fs.closeSync(fd); fd = undefined; } } };
  } catch (error) {
    if (fd !== undefined) try { fs.closeSync(fd); } catch { /* preserve original setup failure */ }
    try { fs.rmSync(directory, { recursive: true, force: true }); } catch { /* preserve original setup failure */ }
    throw error;
  }
}
