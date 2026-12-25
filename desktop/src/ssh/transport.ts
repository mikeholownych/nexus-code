import * as fs from "node:fs/promises";
import * as path from "node:path";
import { randomUUID } from "node:crypto";
import { DesktopError } from "../contracts/protocol.js";
import { profileSchema, type Profile } from "./profiles.js";
import type { Launch } from "../host/supervisor.js";

function configValue(s: string): string {
  if (/[\r\n\0]/.test(s)) throw new DesktopError("invalid", "Invalid SSH configuration");
  return '"' + s.replace(/\\/g, "\\\\").replace(/"/g, '\\"') + '"';
}
/** A private, generated configuration excludes all user and project SSH configuration. */
export async function sshLaunch(ssh: string, profile: Profile, jump: Profile | undefined, command: string, tempRoot: string): Promise<{ launch: Launch; cleanup: () => Promise<void> }> {
  profileSchema.parse(profile);
  if (!profile.key || (profile.jumpId && (!jump || jump.id !== profile.jumpId || !jump.key || jump.jumpId))) throw new DesktopError("denied", "Verified host keys required");
  if (jump) profileSchema.parse(jump);
  const dir = path.join(tempRoot, randomUUID());
  await fs.mkdir(dir, { mode: 0o700 });
  const config = path.join(dir, "config"), known = path.join(dir, "known_hosts");
  try {
    const profiles = jump ? [profile, jump] : [profile];
    await fs.writeFile(known, profiles.map((p, i) => `nexus-${i} ${p.key}\n`).join(""), { mode: 0o600 });
    const sections = profiles.map((p, i) => [
      `Host nexus-${i}`, `  HostName ${p.host}`, `  User ${p.user}`, `  Port ${p.port}`,
      `  HostKeyAlias nexus-${i}`, `  UserKnownHostsFile ${configValue(known)}`,
      "  GlobalKnownHostsFile none", "  StrictHostKeyChecking yes", "  UpdateHostKeys no",
      "  BatchMode yes", ...(p.identity ? ["  IdentitiesOnly yes"] : ["  IdentitiesOnly no"]), "  ForwardAgent no", "  ForwardX11 no", "  ClearAllForwardings yes", "  PermitLocalCommand no",
      "  ControlMaster no", "  ControlPath none", "  RequestTTY no",
      ...(p.identity ? [`  IdentityFile ${configValue(p.identity)}`] : []),
      ...(i === 0 && jump ? ["  ProxyJump nexus-1"] : []),
    ].join("\n")).join("\n");
    await fs.writeFile(config, sections + "\n", { mode: 0o600 });
    return { launch: { executable: ssh, args: ["-F", config, "-T", "nexus-0", command] }, cleanup: () => fs.rm(dir, { recursive: true, force: true }) };
  } catch (e) { await fs.rm(dir, { recursive: true, force: true }); throw e; }
}
