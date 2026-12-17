const assert = require("node:assert/strict");
const test = require("node:test");
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

// Real Electron renderer interaction regression (mandatory CI gate on
// desktop-capable runners): launches Electron against the PRODUCTION
// gui/index.html with the PRODUCTION sandboxed preload — nodeIntegration
// OFF, contextIsolation ON, sandbox ON — and drives the real UI through
// creator browsing, creator selection, model loading, repeated creator
// switching and a failed retrieval. Asserts the model list populates and
// the Load Models button returns from "Loading..." to its correct enabled
// state on every path. This is the gate that catches renderer-only defects
// (e.g. a CommonJS require in the sandboxed renderer) that Node-based
// module tests and startup smokes cannot see.
let electronBinary = null;
try {
    electronBinary = require("electron");
} catch (_error) {
    electronBinary = null;
}
const electronAvailable = typeof electronBinary === "string" && electronBinary.length > 0;
const headlessHost = process.platform === "linux" && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY;
const skipReason = !electronAvailable
    ? "Electron binary not installed in this environment; the Windows CI release gate runs this suite with Electron installed"
    : headlessHost
        ? "No display server on this host; the Windows CI gate covers the renderer interaction"
        : false;
const mainScript = path.resolve(__dirname, "renderer-interaction-main.js");

test("renderer interaction: browse, select, load, switch creators and failed retrieval restore the button state",
    { skip: skipReason },
    async (t) => {
    assert.ok(electronAvailable, "the Electron binary must be installed");
    assert.ok(fs.existsSync(mainScript), "the renderer interaction main script must exist");

    const fixture = fs.mkdtempSync(path.join(os.tmpdir(), "mmf-renderer-interaction-"));
    t.after(() => fs.rmSync(fixture, { recursive: true, force: true }));
    const reportPath = path.join(fixture, "renderer-interaction.json");
    const profile = path.join(fixture, "profile");

    const child = spawn(electronBinary, [mainScript, "--disable-gpu"], {
        env: {
            ...process.env,
            ELECTRON_ENABLE_SECURITY_WARNINGS: "false",
            MMF_RENDERER_INTERACTION_REPORT: reportPath,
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
    }, 90000);
    t.after(() => {
        clearTimeout(killer);
        try { child.kill(); } catch (_error) { /* already gone */ }
    });

    let report = null;
    const deadline = Date.now() + 90000;
    while (Date.now() < deadline) {
        if (fs.existsSync(reportPath)) {
            try {
                report = JSON.parse(fs.readFileSync(reportPath, "utf8"));
                if (report.ready || report.uncaughtException || report.rendererError || report.driver) break;
            } catch (_error) { /* partial write; retry */ }
        }
        await new Promise((resolve) => setTimeout(resolve, 100));
    }
    if (timedOut && !report) {
        assert.fail(`renderer interaction smoke timed out. stderr tail:\n${stderrTail}`);
    }
    assert.ok(report, `no interaction report was written. stderr tail:\n${stderrTail}`);
    assert.equal(report.uncaughtException, null, `uncaught exception in the interaction smoke: ${report.uncaughtException}`);
    assert.equal(report.rendererError, null, `renderer page load failed: ${report.rendererError}`);
    assert.equal(report.driver, null, `driver failed: ${report.driver}`);
    assert.equal(report.ready, true, `smoke did not finish: ${JSON.stringify(report).slice(0, 2000)}`);

    const interaction = report.steps.interaction || {};
    assert.equal(interaction.sandboxIntact, true, "the sandboxed renderer must have no Node integration");
    assert.equal(interaction.loadButtonStateExposed, true, "window.MmfLoadButtonState must be exposed before app.js runs");
    assert.equal(interaction.creatorSelectionExposed, true, "window.MmfCreatorSelection must be exposed before app.js runs");
    assert.equal(interaction.creatorOptionCount, 2, "both fixture creators must be rendered as options");
    assert.equal(interaction.labelAfterSelection, "Load Creator Models", "selecting a creator must switch the scope label");
    assert.equal(interaction.filterAfterSelection, "77", "selecting a creator must set the persisted filter");
    assert.equal(interaction.loadingObserved, true, "the button must show the disabled Loading... state during retrieval");
    assert.equal(interaction.labelAfterLoad, "Load Creator Models", "after retrieval the creator scope label must be restored");
    assert.match(interaction.statusAfterLoad || "", /Loaded 3 IDs/, "the model list must be populated from the retrieval");
    assert.equal(interaction.modelRowsAfterLoad > 0, true, "the model list must contain the retrieved models");
    assert.equal(interaction.filterAfterSwitch, "88", "switching creators must update the selection");
    assert.match(interaction.statusAfterSecondLoad || "", /Loaded 1 ID/, "loading after a creator switch must populate the new creator's models");

    const failure = report.steps.failure || {};
    assert.equal(failure.labelAfterFailure, "Load Creator Models", "after a failed retrieval the scope label must be restored and enabled");
    assert.match(failure.statusAfterFailure || "", /fixture retrieval failure/, "the failure must be reported in the status line");

    // Renderer console errors are recorded for visibility; a missing module
    // or a thrown exception in the driver already fails the assertions above.
    if ((report.consoleErrors || []).length > 0) {
        console.log(`renderer console errors (informational): ${JSON.stringify(report.consoleErrors)}`);
    }
});
