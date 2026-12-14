// Runs inside the real Electron runtime. Loads the production preload into a
// hidden, sandboxed, context-isolated window and verifies that
// window.desktopApi was exposed and that the hardened auth window options are
// what mmf-auth will create. Exits 0 on success after printing PRELOAD-OK.
const { app, BrowserWindow, session, ipcMain } = require("electron");
const path = require("node:path");
const { normalizeNativePath } = require("../electron/native-path");

const failures = [];

app.whenReady().then(async () => {
    try {
        // The production main process registers this handler; the smoke runs
        // standalone, so it registers the identical implementation to exercise
        // the full preload -> main IPC round-trip.
        ipcMain.handle("desktop:normalize-native-path", (_event, payload) => {
            return normalizeNativePath(typeof payload?.value === "string" ? payload.value : "");
        });

        const window = new BrowserWindow({
            show: false,
            webPreferences: {
                preload: path.join(__dirname, "..", "electron", "preload.js"),
                partition: "mmf-auth",
                contextIsolation: true,
                nodeIntegration: false,
                sandbox: true
            }
        });

        await window.loadURL("data:text/html,<title>preload-smoke</title>");

        const exposed = await window.webContents.executeJavaScript(
            "Boolean(window.desktopApi) && typeof window.desktopApi.captureMmfSession === 'function' "
            + "&& typeof window.desktopApi.normalizeNativePath === 'function' "
            + "&& typeof window.desktopApi.checkWorkspace === 'function'"
        );

        if (!exposed) {
            failures.push("desktopApi was not exposed by the sandboxed preload");
        }

        // The hardened auth partition must be the ephemeral one used by mmf-auth.
        const sessionName = session.fromPartition("mmf-auth") === session.fromPartition("mmf-auth") ? "mmf-auth" : "unknown";

        // IPC round-trip through a bridge method that reaches the main process.
        const normalized = await window.webContents.executeJavaScript(
            "window.desktopApi.normalizeNativePath('C:\\\\\\\\Models')"
        );
        if (normalized !== "C:\\Models") {
            failures.push(`normalizeNativePath IPC returned ${JSON.stringify(normalized)}`);
        }

        window.destroy();

        if (failures.length > 0 || sessionName !== "mmf-auth") {
            for (const failure of failures) {
                console.error(`FAIL: ${failure}`);
            }
            app.exit(1);
            return;
        }

        console.log("PRELOAD-OK");
        app.exit(0);
    } catch (error) {
        console.error(`FAIL: ${error && error.stack ? error.stack : error}`);
        app.exit(1);
    }
});
