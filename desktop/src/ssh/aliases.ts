import { randomUUID } from "node:crypto";
import * as path from "node:path";
import { DesktopError } from "../contracts/protocol.js";
import { profileSchema, type Profile } from "./profiles.js";

/** Import a deliberately small, non-executing subset of an explicitly selected SSH config. */
export function importAlias(config: string, alias: string, home: string): Profile {
  if (!/^[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,100}$/.test(alias) || config.length > 131072) throw new DesktopError("invalid", "Invalid alias");
  const fields = new Map<string, string>();
  let selected = false, found = false;
  for (const line of config.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const match = /^([a-zA-Z][a-zA-Z0-9]*)[ \t=]+(?:"([^"\r\n]*)"|([^\s#]+))(?:[ \t]*(?:#.*)?)$/.exec(trimmed);
    if (!match) {
      if (selected) throw new DesktopError("invalid", "Unsupported SSH configuration");
      continue;
    }
    const key = match[1].toLowerCase(), value = match[2] ?? match[3];
    if (key === "host") {
      selected = value === alias;
      if (selected && found) throw new DesktopError("invalid", "Duplicate alias");
      if (selected) found = true;
    } else if (key === "match" || key === "include") {
      if (selected) throw new DesktopError("invalid", "Unsupported SSH configuration");
      selected = false;
    } else if (selected) {
      if (!["hostname", "user", "port", "identityfile"].includes(key) || fields.has(key))
        throw new DesktopError("invalid", "Unsupported SSH configuration");
      fields.set(key, value);
    }
  }
  if (!found || !fields.has("user")) throw new DesktopError("invalid", "Alias needs an explicit user");
  let identity = fields.get("identityfile");
  if (identity?.startsWith("~/") || identity?.startsWith("~\\")) identity = path.join(home, identity.slice(2));
  if (identity && (!path.isAbsolute(identity) || /[%$\r\n\0]/.test(identity))) throw new DesktopError("invalid", "Invalid identity reference");
  return profileSchema.parse({ id: randomUUID(), name: alias, host: fields.get("hostname") ?? alias,
    user: fields.get("user"), port: Number(fields.get("port") ?? 22), directory: "/", ...(identity ? { identity } : {}) });
}
