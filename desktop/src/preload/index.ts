import { contextBridge, ipcRenderer } from "electron";
import type { Profile } from "../ssh/profiles.js";

const bridge = {
  onDisconnected: (listener: () => void) => {
    const handler = () => listener();
    ipcRenderer.on("workspace.disconnected", handler);
    return () => { ipcRenderer.removeListener("workspace.disconnected", handler); };
  },
  newWindow: () => ipcRenderer.invoke("window.new"),
  openLocal: () => ipcRenderer.invoke("workspace.local"),
  close: () => ipcRenderer.invoke("workspace.close"),
  rollback: () => ipcRenderer.invoke("workspace.rollback"),
  checkRuntime: () => ipcRenderer.invoke("workspace.checkRuntime"),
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
