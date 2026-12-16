const assert = require("node:assert/strict");
const test = require("node:test");
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { once } = require("node:events");

// Real application startup smoke: launches the PRODUCTION Electron main
// process (electron/main.js) exactly as the packaged application does and
// asserts that it reaches its main window without uncaught exceptions.
// Alpha.24 shipped a startup crash (missing import in main.js) that every
// offline module test passed — this gate exists so that cannot happen
// again. It runs wherever the Electron binary is installed, including the
// Windows CI release gate.
// The Electron binary resolves to a path string in a plain Node context.
// Environments without it (e.g. a dev machine without node_modules) skip
// this suite with an explicit reason; the CI release gate runs it with
// Electron installed, where it is mandatory.
let electronBinary = null;
try {
    electronBinary = require("electron");
} catch (_error) {
    electronBinary = null;
}
const electronAvailable = typeof electronBinary === "string" && electronBinary.length > 0;
const headlessHost = process.platform === "linux" && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY;
const skipReason = !electronAvailable
    ? "Electron binary not installed in this environment; the CI release gate runs this suite with Electron installed"
    : headlessHost
        ? "No display server on this host; the packaged-application smoke and the Windows CI release gate cover startup"
        : false;
const mainScript = path.resolve(__dirname, "..", "electron", "main.js");

test("production main.js reaches its main window without uncaught exceptions",
    { skip: skipReason },
    async (t) => {
    assert.ok(electronAvailable, "the Electron binary must be installed");
    assert.ok(fs.existsSync(mainScript), "electron/main.js must exist");

    const fixture = fs.mkdtempSync(path.join(os.tmpdir(), "mmf-startup-smoke-"));
    t.after(() => fs.rmSync(fixture, { recursive: true, force: true }));
    const reportPath = path.join(fixture, "startup-smoke.json");
    const profile = path.join(fixture, "profile");

    const child = spawn(electronBinary, [mainScript, "--disable-gpu"], {
        env: {
            ...process.env,
            ELECTRON_ENABLE_SECURITY_WARNINGS: "false",
            MMF_MAIN_STARTUP_SMOKE: "1",
            MMF_STARTUP_SMOKE_REPORT: reportPath,
            MMF_SMOKE_PROFILE: profile
        },
        stdio: ["ignore", "pipe", "pipe"]
    });
    let stderrTail = "";
    child.stderr.on("data", (chunk) => {
        stderrTail = `${stderrTail}${chunk}`.slice(-4000);
    });

    let timedOut = false;
    const killer = setTimeout(() => {
        timedOut = true;
        try { child.kill(); } catch (_error) { /* already gone */ }
    }, 60000);
    t.after(() => {
        clearTimeout(killer);
        try { child.kill(); } catch (_error) { /* already gone */ }
    });

    // Wait for the smoke report the main process writes once its main
    // window finished loading (or failed).
    let report = null;
    const deadline = Date.now() + 60000;
    while (Date.now() < deadline) {
        if (fs.existsSync(reportPath)) {
            try {
                report = JSON.parse(fs.readFileSync(reportPath, "utf8"));
                if (report.ready || report.uncaughtException || report.rendererError) break;
            } catch (_error) { /* partial write; retry */ }
        }
        await new Promise((resolve) => setTimeout(resolve, 250));
    }

    if (!fs.existsSync(reportPath) || Date.now() >= deadline) {
        try { child.kill(); } catch (_error) { /* already gone */ }
    }
    const closeResult = await Promise.race([
        once(child, "close"),
        new Promise((resolve) => setTimeout(() => resolve([null, "SIGKILL"]), 10000))
    ]);
    const [code] = closeResult;
    clearTimeout(killer);

    assert.ok(report, `no startup report was produced (exit ${code})${stderrTail ? `; stderr: ${stderrTail}` : ""}`);
    assert.equal(timedOut, false, "the application did not reach its main window in time");
    assert.equal(report.uncaughtException, null, `uncaught exception during startup: ${report.uncaughtException}`);
    assert.equal(report.unhandledRejection, null, `unhandled rejection during startup: ${report.unhandledRejection}`);
    assert.equal(report.rendererError, null, `main window failed to load: ${report.rendererError}`);
    if (Array.isArray(report.consoleErrors) && report.consoleErrors.length > 0) {
        console.warn(`startup smoke: ${report.consoleErrors.length} renderer console error(s) recorded (non-fatal):`, report.consoleErrors);
    }
    assert.equal(report.ready, true, "the main window did not finish loading");
    assert.equal(code, 0, `the application exited with ${code} instead of the clean smoke exit`);
});
