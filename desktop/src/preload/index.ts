import { contextBridge, ipcRenderer } from "electron";
import type { Input, Scope } from "../contracts/protocol.js";
import { featureOperations } from "../contracts/features.js";
import type { Profile } from "../ssh/profiles.js";

type Feature = keyof typeof featureOperations;
type Features = { [K in Feature]: (input: Omit<Input<K>, keyof Scope>) => Promise<unknown> };
const features = Object.fromEntries((Object.keys(featureOperations) as Feature[]).map(
  method => [method, (input: unknown) => ipcRenderer.invoke("feature." + method, input)]
)) as Features;
const bridge = {
  features,
  onStream: (listener: (event: { stream: string; data: string | null; terminal?: string }) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, value: Parameters<typeof listener>[0]) => listener(value);
    ipcRenderer.on("workspace.stream", handler);
    return () => { ipcRenderer.removeListener("workspace.stream", handler); };
  },
  acknowledge: (stream: string, bytes: number) => ipcRenderer.invoke("stream.ack", { stream, bytes }),
  cancelStream: (stream: string) => ipcRenderer.invoke("stream.cancel", stream),
  onDisconnected: (listener: () => void) => {
    const handler = () => listener();
    ipcRenderer.on("workspace.disconnected", handler);
    return () => { ipcRenderer.removeListener("workspace.disconnected", handler); };
  },
  zoom: (delta: number) => ipcRenderer.invoke("window.zoom", delta),
  newWindow: () => ipcRenderer.invoke("window.new"),
  openLocal: () => ipcRenderer.invoke("workspace.local"),
  close: () => ipcRenderer.invoke("workspace.close"),
  switchWorktree: (root: string) => ipcRenderer.invoke("workspace.worktree", root),
  rollback: () => ipcRenderer.invoke("workspace.rollback"),
  checkRuntime: () => ipcRenderer.invoke("workspace.checkRuntime"),
  exportEvidence: (turnId: string) => ipcRenderer.invoke("workspace.exportEvidence", turnId),
  read: (segments: string[]) => ipcRenderer.invoke("workspace.read", segments),
  importAlias: (alias: string) => ipcRenderer.invoke("profiles.importAlias", alias),
  listProfiles: () => ipcRenderer.invoke("profiles.list"),
  saveProfile: (profile: Profile) => ipcRenderer.invoke("profiles.put", profile),
  deleteProfile: (id: string) => ipcRenderer.invoke("profiles.remove", id),
  duplicateProfile: (id: string) => ipcRenderer.invoke("profiles.duplicate", id),
  resetKey: (id: string) => ipcRenderer.invoke("profiles.resetKey", id),
  verifyProfile: (id: string) => ipcRenderer.invoke("profiles.verify", id),
  connectProfile: (id: string) => ipcRenderer.invoke("profiles.connect", id),
};
contextBridge.exposeInMainWorld("nexusDesktop", bridge);
export type DesktopBridge = typeof bridge;
