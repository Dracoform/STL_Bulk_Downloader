// Runtime regression test: verifies the sandboxed preload initializes without
// error and exposes the desktopApi bridge (alpha.12 regression — a local
// require() in the preload killed contextBridge.exposeInMainWorld, leaving the
// GUI in "desktop mode unavailable").
//
// Requires the electron dev dependency (installed by `npm ci` on CI). Skips —
// never passes vacuously — on Linux CI runners without a display, because
// Electron cannot initialize its windowing stack there.
const { spawnSync } = require("node:child_process");
const path = require("node:path");

const repository = path.resolve(__dirname, "..");
let electronBinary = "";
try {
    electronBinary = require(path.join(repository, "node_modules", "electron"));
} catch (_error) {
    console.log("skipped: electron dev dependency is not installed (run npm ci)");
    process.exit(0);
}

if (process.platform === "linux" && !process.env.DISPLAY) {
    console.log("skipped on linux: no display server available for Electron runtime");
    process.exit(0);
}

const smokeScript = path.join(repository, "_tools", "smoke_preload_runtime.js");
const result = spawnSync(electronBinary, [smokeScript], {
    cwd: repository,
    encoding: "utf8",
    timeout: 120000,
    env: { ...process.env, ELECTRON_ENABLE_LOGGING: "0" }
});

const output = `${result.stdout || ""}${result.stderr || ""}`;
console.log(output.trim());

if (result.status !== 0) {
    console.error(`FAIL: Electron preload runtime smoke exited with ${result.status === null ? "signal " + result.signal : "code " + result.status}`);
    process.exit(1);
}
if (!/PRELOAD-OK/.test(output)) {
    console.error("FAIL: Electron preload runtime smoke did not report PRELOAD-OK.");
    process.exit(1);
}
console.log("passed: preload initializes in the packaged runtime and exposes desktopApi");
