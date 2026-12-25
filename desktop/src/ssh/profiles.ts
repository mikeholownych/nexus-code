import { z } from "zod";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { DesktopError } from "../contracts/protocol.js";

const exec = promisify(execFile);
const host = z.string().min(1).max(253).regex(/^(?!-)[a-zA-Z0-9._:-]+$/);
const user = z.string().min(1).max(64).regex(/^[a-zA-Z0-9_][a-zA-Z0-9_.-]*$/);
export const profileSchema = z.object({
  id: z.string().uuid(), name: z.string().min(1).max(100), host, user,
  port: z.number().int().min(1).max(65535), identity: z.string().min(1).max(4096).refine(s => path.isAbsolute(s) && !/[%$\r\n\0]/.test(s)).optional(),
  jumpId: z.string().uuid().optional(), directory: z.string().min(1).max(4096),
  key: z.string().regex(/^(ssh-ed25519|ecdsa-sha2-nistp(?:256|384|521)|ssh-rsa) [A-Za-z0-9+/]+={0,2}$/).optional(),
}).strict();
export type Profile = z.infer<typeof profileSchema>;
const storeSchema = z.object({ version: z.literal(1), profiles: z.array(profileSchema).max(200) }).strict();
export function fingerprint(key: string): string {
  const bytes = Buffer.from(key.split(" ")[1] ?? "", "base64");
  if (!bytes.length) throw new DesktopError("invalid", "Invalid host key");
  return "SHA256:" + createHash("sha256").update(bytes).digest("base64").replace(/=+$/, "");
}
export class ProfileStore {
  private writes: Promise<unknown> = Promise.resolve();
  constructor(private readonly file: string) {}
  private update<T>(fn: (profiles: Profile[]) => Promise<T>): Promise<T> {
    const next = this.writes.then(async () => fn(await this.list()));
    this.writes = next.catch(() => {});
    return next;
  }
  async list(): Promise<Profile[]> {
    try { return storeSchema.parse(JSON.parse(await fs.readFile(this.file, "utf8"))).profiles; }
    catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOENT") return []; throw e; }
  }
  private async save(profiles: Profile[]): Promise<void> {
    const data = storeSchema.parse({ version: 1, profiles });
    await fs.mkdir(path.dirname(this.file), { recursive: true, mode: 0o700 });
    const tmp = this.file + "." + randomUUID();
    try { await fs.writeFile(tmp, JSON.stringify(data), { mode: 0o600, flag: "wx" }); await fs.rename(tmp, this.file); }
    finally { await fs.rm(tmp, { force: true }); }
  }
  async put(profile: Profile): Promise<void> {
    const p = profileSchema.parse(profile);
    await this.update(async profiles => {
      if (p.jumpId === p.id || (p.jumpId && !profiles.some(v => v.id === p.jumpId && !v.jumpId)) ||
        (p.jumpId && profiles.some(v => v.jumpId === p.id))) throw new DesktopError("invalid", "Invalid jump profile");
      const old = profiles.find(v => v.id === p.id);
      if (old && (old.host !== p.host || old.port !== p.port || old.user !== p.user) && p.key) throw new DesktopError("denied", "Changed destination requires new host trust");
      await this.save([...profiles.filter(v => v.id !== p.id), p]);
    });
  }
  async remove(id: string): Promise<void> {
    await this.update(async profiles => {
      if (profiles.some(p => p.jumpId === id)) throw new DesktopError("conflict", "Profile is used as a jump host");
      await this.save(profiles.filter(p => p.id !== id));
    });
  }
  async duplicate(id: string): Promise<Profile> {
    return this.update(async profiles => {
      const old = profiles.find(p => p.id === id);
      if (!old) throw new DesktopError("invalid", "Profile not found");
      const copy = { ...old, id: randomUUID(), name: (old.name + " copy").slice(0, 100), key: undefined };
      await this.save([...profiles, copy]); return copy;
    });
  }
}
export async function scanHostKey(profile: Profile, keyscan: string): Promise<{ key: string; fingerprint: string }[]> {
  profileSchema.parse(profile);
  const { stdout } = await exec(keyscan, ["-T", "5", "-p", String(profile.port), profile.host], { timeout: 8000, maxBuffer: 65536 });
  return stdout.split("\n").flatMap(line => {
    const m = /^\S+ (ssh-ed25519|ecdsa-sha2-nistp(?:256|384|521)|ssh-rsa) ([A-Za-z0-9+/]+={0,2})$/.exec(line.trim());
    if (!m) return [];
    const key = m[1] + " " + m[2]; return [{ key, fingerprint: fingerprint(key) }];
  });
}
/** Quote one argument for the remote POSIX shell. Local SSH is always spawned without a shell. */
export function shellQuote(value: string): string {
  if (value.includes("\0")) throw new DesktopError("invalid", "Invalid argument");
  return "'" + value.replace(/'/g, "'\\''") + "'";
}
