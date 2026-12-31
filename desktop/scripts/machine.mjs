import * as fs from "node:fs/promises";
/** Read executable headers without running the candidate. */
export async function machine(file, platform, arch) {
  const handle = await fs.open(file);
  try {
    const h = Buffer.alloc(4096);
    const { bytesRead } = await handle.read(h, 0, h.length, 0);
    const b = h.subarray(0, bytesRead);
    if (platform === "linux" && b.subarray(0, 4).equals(Buffer.from([0x7f, 0x45, 0x4c, 0x46])) && b[4] === 2 && b[5] === 1)
      return b.readUInt16LE(18) === ({ x64: 62, arm64: 183 })[arch];
    if (platform === "win32" && b.length >= 64 && b.toString("ascii", 0, 2) === "MZ") {
      const offset = b.readUInt32LE(0x3c);
      return offset + 6 <= b.length && b.toString("ascii", offset, offset + 4) === "PE\0\0" &&
        b.readUInt16LE(offset + 4) === ({ x64: 0x8664, arm64: 0xaa64 })[arch];
    }
    if (platform === "darwin" && b.length >= 8 && b.readUInt32LE(0) === 0xfeedfacf)
      return b.readUInt32LE(4) === ({ x64: 0x01000007, arm64: 0x0100000c })[arch];
    // Universal Mach-O files contain big-endian architecture records.
    if (platform === "darwin" && b.length >= 8 && b.readUInt32BE(0) === 0xcafebabe) {
      const count = b.readUInt32BE(4), cpu = ({ x64: 0x01000007, arm64: 0x0100000c })[arch];
      if (count > 32 || 8 + count * 20 > b.length) return false;
      for (let i = 0; i < count; i++) if (b.readUInt32BE(8 + i * 20) === cpu) return true;
    }
    return false;
  } finally { await handle.close(); }
}
