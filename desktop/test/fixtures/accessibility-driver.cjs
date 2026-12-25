/* eslint-disable @typescript-eslint/no-require-imports -- Electron CommonJS entry */
const { app, BrowserWindow } = require("electron");
const path = require("node:path");
const assert = require("node:assert/strict");
const delay = () => new Promise(resolve => setTimeout(resolve, 80));
app.whenReady().then(async () => {
  const win = new BrowserWindow({ width: 800, height: 600, show: true,
    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false } });
  await win.loadFile(path.join(process.env.NEXUS_A11Y_DIR, "index.html"));
  win.focus(); win.webContents.focus(); await delay();
  const js = code => win.webContents.executeJavaScript(code);
  const key = async (keyCode, modifiers = []) => {
    win.webContents.sendInputEvent({ type: "keyDown", keyCode, modifiers });
    if (keyCode === "Return") win.webContents.sendInputEvent({ type: "char", keyCode, modifiers });
    win.webContents.sendInputEvent({ type: "keyUp", keyCode, modifiers });
    await delay();
  };
  await js('document.getElementById("open").focus()');
  await key("Return");
  assert.equal(await js('document.activeElement.id'), "first");
  assert.equal(await js('document.querySelector("[role=dialog]").getAttribute("aria-label")'), "Commands");
  assert.equal(await js('document.querySelector("[role=dialog]").getAttribute("aria-modal")'), "true");
  await key("Tab", ["shift"]);
  assert.equal(await js('document.activeElement.id'), "last");
  await key("Tab");
  assert.equal(await js('document.activeElement.id'), "first");
  await key("Tab");
  assert.equal(await js('document.activeElement.id'), "last");
  await key("Escape");
  assert.equal(await js('document.activeElement.id'), "open");
  assert.equal(await js('document.querySelector("[role=dialog]") === null'), true);
  win.destroy(); app.exit(0);
}).catch(e => { console.error(e); app.exit(1); });
