// Run with the selected Electron binary. This fixture uses no account or network.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const { app, BrowserWindow, ipcMain, session } = require("electron");
const { createDesktopIpcRegistrar, protectDesktopNavigation } = require("../electron/desktop-ipc");

const fixture = fs.mkdtempSync(path.join(os.tmpdir(), "stl-electron-smoke-"));
const preload = path.join(fixture, "preload.js");
const page = path.join(fixture, "index.html");
fs.writeFileSync(preload, `
    const { contextBridge, ipcRenderer } = require("electron");
    contextBridge.exposeInMainWorld("runtimeFixture", () => ipcRenderer.invoke("fixture:invoke"));
`);
fs.writeFileSync(page, '<!doctype html><meta charset="utf-8"><title>Offline fixture</title>');
app.setPath("userData", path.join(fixture, "profile"));
app.disableHardwareAcceleration();

let window;
const deadline = setTimeout(() => app.exit(1), 15000);
app.whenReady().then(async () => {
    session.defaultSession.webRequest.onBeforeRequest((request, done) => {
        done({ cancel: !request.url.startsWith("file:") });
    });
    window = new BrowserWindow({
        show: false,
        webPreferences: { preload, contextIsolation: true, sandbox: true, nodeIntegration: false }
    });
    createDesktopIpcRegistrar(ipcMain, () => window, pathToFileURL(page).href)("fixture:invoke", () => "offline-ok");
    protectDesktopNavigation(window.webContents);
    await window.loadFile(page);
    assert.equal(await window.webContents.executeJavaScript("window.runtimeFixture()"), "offline-ok");
    assert.equal(process.versions.electron, require("../package.json").devDependencies.electron);
    clearTimeout(deadline);
    console.log("Pinned Electron cold start and sandboxed desktop IPC passed.");
    app.exit(0);
}).catch((error) => {
    console.error(error.message);
    app.exit(1);
});

app.on("quit", () => {
    try {
        fs.rmSync(fixture, { recursive: true, force: true });
    } catch (_error) {
        // This profile contains only synthetic data. The OS may still hold files open.
    }
});
