import { app, BrowserWindow, dialog, ipcMain, session as electronSession, type IpcMainInvokeEvent } from "electron";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { Session } from "./session.js";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import { importAlias } from "../ssh/aliases.js";
import { ProfileStore, profileSchema, scanHostKey, fingerprint } from "../ssh/profiles.js";
import { DesktopError } from "../contracts/protocol.js";
import { featureOperations } from "../contracts/features.js";

const smoke = process.env.NEXUS_DESKTOP_SMOKE === "1" && process.argv.includes("--nexus-desktop-smoke");
if (smoke && process.env.NEXUS_DESKTOP_SMOKE_ROOT && path.isAbsolute(process.env.NEXUS_DESKTOP_SMOKE_ROOT))
  app.setPath("userData", process.env.NEXUS_DESKTOP_SMOKE_ROOT);

const windows = new Map<number, { window: BrowserWindow; session: Session; profile?: string }>();
const pendingCloses = new Set<Promise<void>>();
const page = path.join(__dirname, "renderer.html");
const profileId = z.string().uuid();
let profiles: ProfileStore;
function sshTool(name: "ssh" | "ssh-keyscan"): string {
  // Never search a workspace-controlled PATH for security-sensitive executables.
  if (process.platform === "win32") return path.join(process.env.SystemRoot || "C:\\Windows", "System32", "OpenSSH", name + ".exe");
  return "/usr/bin/" + name;
}
function createWindow(): void {
  const window = new BrowserWindow({
    width: 1200, height: 800, minWidth: 700, minHeight: 480,
    webPreferences: { preload: path.join(__dirname, "preload.cjs"), contextIsolation: true, nodeIntegration: false, sandbox: true, webSecurity: true },
  });
  const id = window.webContents.id;
  const owned = new Session(() => { if (!window.isDestroyed()) window.webContents.send("workspace.disconnected"); },
    (stream, data, terminal) => { if (!window.isDestroyed()) window.webContents.send("workspace.stream", { stream, data, terminal }); });
  windows.set(id, { window, session: owned });
  window.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  window.webContents.on("will-navigate", e => e.preventDefault());
  window.webContents.on("will-attach-webview", e => e.preventDefault());
  window.on("closed", () => {
    windows.delete(id);
    const closing = owned.close(); pendingCloses.add(closing);
    void closing.then(() => pendingCloses.delete(closing), () => pendingCloses.delete(closing));
  });
  void window.loadFile(page);
  if (smoke) {
    window.webContents.once("did-finish-load", () => {
      void window.webContents.executeJavaScript("document.querySelector('main') !== null").then(async ready => {
        if (!ready) throw new Error("Renderer did not load");
        const probe = new Session();
        const os = await import("node:os");
        const fs = await import("node:fs/promises");
        const configured = process.env.NEXUS_DESKTOP_SMOKE_ROOT;
        const temp = configured ? path.resolve(configured) : await fs.mkdtemp(path.join(os.tmpdir(), "nexus smoke "));
        try {
          await probe.local(temp);
          if (app.isPackaged) {
            const runtime = await probe.checkRuntime();
            if (runtime.sdk !== 3 || runtime.sidecar !== 1) throw new Error("Bundled runtime handshake failed");
          }
        } finally { await probe.close(); if (!configured) await fs.rm(temp, { recursive: true, force: true }); }
        console.log("NEXUS_DESKTOP_SMOKE_OK"); app.quit();
      }).catch(error => { console.error("Desktop smoke failed", error); app.exit(1); });
    });
  }
}
function owner(event: IpcMainInvokeEvent) {
  const entry = windows.get(event.sender.id);
  let file = "";
  try { file = fileURLToPath(event.senderFrame?.url ?? ""); } catch { /* invalid URL */ }
  if (!entry || event.senderFrame !== event.sender.mainFrame || file !== page) throw new Error("Unauthorized sender");
  return entry;
}
function handle(name: string, fn: (entry: ReturnType<typeof owner>, arg: unknown) => Promise<unknown> | unknown): void {
  ipcMain.handle(name, async (event, arg: unknown) => {
    try { return { ok: true, value: await fn(owner(event), arg) }; }
    catch (e) { return { ok: false, error: e instanceof DesktopError ? e.reason : "unavailable" }; }
  });
}
async function disconnectProfiles(id: string): Promise<void> {
  const all = await profiles.list();
  const affected = new Set([id, ...all.filter(p => p.jumpId === id).map(p => p.id)]);
  for (const w of windows.values()) if (w.profile && affected.has(w.profile)) {
    await w.session.close(); w.profile = undefined; w.window.webContents.send("workspace.disconnected");
  }
}
async function confirm(window: BrowserWindow, message: string, detail: string): Promise<boolean> {
  const answer = await dialog.showMessageBox(window, { type: "warning", message, detail, buttons: ["Cancel", "Continue"], defaultId: 0, cancelId: 0 });
  return answer.response === 1;
}
app.whenReady().then(() => {
  profiles = new ProfileStore(path.join(app.getPath("userData"), "profiles-v1.json"));
  electronSession.defaultSession.setPermissionRequestHandler((_wc, _permission, callback) => callback(false));
  electronSession.defaultSession.setPermissionCheckHandler(() => false);
  electronSession.defaultSession.on("will-download", e => e.preventDefault());
  handle("window.zoom", (entry, arg) => {
    const delta = z.number().int().min(-1).max(1).parse(arg);
    const contents = entry.window.webContents;
    contents.setZoomFactor(delta === 0 ? 1 : Math.max(0.75, Math.min(2, contents.getZoomFactor() + delta * 0.1)));
  });
  handle("window.new", () => { createWindow(); });
  handle("workspace.local", async entry => {
    const selected = await dialog.showOpenDialog(entry.window, { properties: ["openDirectory"] });
    if (selected.canceled || !selected.filePaths[0]) throw new DesktopError("cancelled", "Cancelled");
    const root = selected.filePaths[0];
    if (!await confirm(entry.window, "Trust this workspace?", root)) throw new DesktopError("denied", "Trust declined");
    return entry.session.local(root);
  });
  handle("workspace.worktree", async (entry, arg) => {
    const root = z.string().min(1).max(8192).parse(arg);
    if (!await confirm(entry.window, "Switch workspace to linked worktree?", root)) throw new DesktopError("cancelled", "Cancelled");
    return entry.session.switchWorktree(root);
  });
  handle("workspace.rollback", async entry => {
    if (!entry.profile) throw new DesktopError("denied", "No remote workspace");
    if (!await confirm(entry.window, "Roll back the remote runtime?", "The current connection will close. The previous signed generation must pass a new handshake."))
      throw new DesktopError("cancelled", "Cancelled");
    return entry.session.rollback();
  });
  handle("workspace.checkRuntime", entry => entry.session.checkRuntime());
  handle("workspace.exportEvidence", async (entry, arg) => {
    const turnId = z.string().uuid().parse(arg);
    const { preview } = await entry.session.feature("agent.export", { turnId });
    const selected = await dialog.showSaveDialog(entry.window, { title: "Save redacted evidence", defaultPath: "nexus-evidence.json",
      filters: [{ name: "JSON", extensions: ["json"] }] });
    if (selected.canceled || !selected.filePath) throw new DesktopError("cancelled", "Cancelled");
    await fs.writeFile(selected.filePath, preview + "\n", { mode: 0o600 });
    return { saved: true };
  });
  handle("workspace.read", (entry, arg) => entry.session.read(z.array(z.string().max(255)).min(1).max(128).parse(arg)));
  handle("workspace.close", async entry => { await entry.session.close(); entry.profile = undefined; });
  for (const method of Object.keys(featureOperations) as (keyof typeof featureOperations)[]) {
    handle("feature." + method, async (entry, arg) => {
      // The host validates the full scoped request again. Renderer cannot supply scope.
      if (!arg || typeof arg !== "object" || "workspaceId" in arg || "generation" in arg)
        throw new DesktopError("invalid", "Invalid feature request");
      if (method === "fs.remove" && !await confirm(entry.window, "Delete workspace file?", "This removes the file from the execution host."))
        throw new DesktopError("cancelled", "Cancelled");
      if (["pty.start", "debug.start", "tests.run", "tests.discover", "language.start"].includes(method)) {
        if (!await confirm(entry.window, "Start host process?", method + " runs on the selected execution host."))
          throw new DesktopError("cancelled", "Cancelled");
      }
      return entry.session.feature(method, arg as never);
    });
  }
  handle("stream.ack", (entry, arg) => {
    const v = z.object({ stream: z.string().uuid(), bytes: z.number().int().positive().max(49152) }).strict().parse(arg);
    entry.session.acknowledge(v.stream, v.bytes);
  });
  handle("stream.cancel", (entry, arg) => entry.session.cancel(z.string().uuid().parse(arg)));
  handle("profiles.list", () => profiles.list());
  handle("profiles.importAlias", async (entry, arg) => {
    const alias = z.string().regex(/^[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,100}$/).parse(arg);
    const result = await dialog.showOpenDialog(entry.window, { properties: ["openFile"], title: "Select an SSH configuration to import" });
    if (result.canceled || !result.filePaths[0]) throw new DesktopError("cancelled", "Cancelled");
    const file = result.filePaths[0];
    if ((await fs.stat(file)).size > 131072) throw new DesktopError("invalid", "Configuration too large");
    return importAlias(await fs.readFile(file, "utf8"), alias, os.homedir());
  });
  handle("profiles.put", async (_entry, arg) => {
    const p = profileSchema.parse(arg), old = (await profiles.list()).find(v => v.id === p.id);
    // Renderer cannot introduce or replace a trusted key.
    if (p.key !== old?.key) throw new DesktopError("denied", "Use host verification");
    const changedTarget = old && (old.host !== p.host || old.port !== p.port || old.user !== p.user);
    if (old && JSON.stringify(old) !== JSON.stringify(p)) {
      await disconnectProfiles(p.id);
      const current = (await profiles.list()).find(v => v.id === p.id);
      if (current?.key !== p.key || !current) throw new DesktopError("conflict", "Profile trust changed; reload before saving");
    }
    await profiles.put(changedTarget ? { ...p, key: undefined } : p);
  });
  handle("profiles.remove", async (_entry, arg) => {
    const id = profileId.parse(arg);
    await disconnectProfiles(id);
    await profiles.remove(id);
  });
  handle("profiles.duplicate", (_entry, arg) => profiles.duplicate(profileId.parse(arg)));
  handle("profiles.resetKey", async (entry, arg) => {
    const id = profileId.parse(arg), p = (await profiles.list()).find(v => v.id === id);
    if (!p) throw new DesktopError("invalid", "Unknown profile");
    if (!await confirm(entry.window, "Remove trusted SSH key?", "Verify the replacement fingerprint through a trusted source before reconnecting."))
      throw new DesktopError("cancelled", "Cancelled");
    await disconnectProfiles(id); await profiles.put({ ...p, key: undefined });
  });
  handle("profiles.verify", async (entry, arg) => {
    const id = profileId.parse(arg), all = await profiles.list(), p = all.find(v => v.id === id);
    if (!p) throw new DesktopError("invalid", "Unknown profile");
    const jump = p.jumpId ? all.find(v => v.id === p.jumpId) : undefined;
    if (p.jumpId && !jump) throw new DesktopError("denied", "Verified jump profile required");
    const keys = await scanHostKey(p, sshTool("ssh-keyscan"), jump, sshTool("ssh"));
    const key = p.key ? keys.find(k => k.key === p.key) : keys.find(k => k.key.startsWith("ssh-ed25519 ")) ?? keys[0];
    if (!key) throw new DesktopError("denied", "Host key changed or unavailable");
    if (!p.key) {
      if (!await confirm(entry.window, "Verify SSH host fingerprint", `${p.user}@${p.host}:${p.port}\n${fingerprint(key.key)}\nCompare with a trusted source before continuing.`))
        throw new DesktopError("denied", "Host key declined");
      const current = (await profiles.list()).find(v => v.id === p.id);
      if (!current || current.host !== p.host || current.port !== p.port || current.user !== p.user ||
        current.directory !== p.directory || current.jumpId !== p.jumpId || current.key !== p.key)
        throw new DesktopError("conflict", "Profile changed during host verification; verify again");
      await profiles.put({ ...current, key: key.key });
    }
    return key.fingerprint;
  });
  handle("profiles.connect", async (entry, arg) => {
    const all = await profiles.list(), p = all.find(v => v.id === profileId.parse(arg));
    if (!p?.key) throw new DesktopError("denied", "Verify the host first");
    if (entry.profile) throw new DesktopError("conflict", "Close the current remote workspace before connecting");
    if (!await confirm(entry.window, "Trust this remote workspace?", `${p.user}@${p.host}:${p.port}\n${p.directory}\n${fingerprint(p.key)}`))
      throw new DesktopError("denied", "Trust declined");
    const currentAll = await profiles.list(), current = currentAll.find(v => v.id === p.id);
    if (!current || JSON.stringify(current) !== JSON.stringify(p)) throw new DesktopError("conflict", "Profile changed during connection confirmation");
    entry.profile = p.id;
    try { return await entry.session.remote(current, currentAll.find(v => v.id === current.jumpId), sshTool("ssh"), path.join(app.getPath("userData"), "ssh-sessions")); }
    catch (e) { if (entry.profile === p.id) entry.profile = undefined; throw e; }
  });
  createWindow();
  app.on("activate", () => { if (!BrowserWindow.getAllWindows().length) createWindow(); });
});
app.on("window-all-closed", () => { if (process.platform !== "darwin") app.quit(); });
let quitting = false;
app.on("before-quit", event => {
  if (quitting) return;
  event.preventDefault(); quitting = true;
  void Promise.all([...pendingCloses, ...[...windows.values()].map(v => v.session.close())]).finally(() => app.quit());
});
