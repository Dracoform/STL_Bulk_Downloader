// Run through the selected Electron with a disposable user-data directory.
// Set MMF_NATIVE_FIXTURE_DIR and run with MMF_NATIVE_FIXTURE_PHASE set to seed, restart, then cleared.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { app, safeStorage } = require("electron");
const { createDesktopCredentialStore } = require("../electron/desktop-credential-store");

const fixture = process.env.MMF_NATIVE_FIXTURE_DIR;
const phase = process.env.MMF_NATIVE_FIXTURE_PHASE;
if (process.platform !== "darwin" || !path.isAbsolute(fixture || "")
    || !["seed", "restart", "cleared"].includes(phase)) {
    console.error("Supply a disposable macOS fixture directory and a verification phase.");
    process.exit(1);
}

app.setName("STL Originals Development Fixture");
app.setPath("userData", path.join(fixture, "profile"));
app.disableHardwareAcceleration();

const cookie = "PHPSESSID=fixture-native-php; cf_clearance=fixture-native-edge";
const paths = {
    legacyFile: path.join(fixture, "legacy.json"),
    preferencesFile: path.join(fixture, "prefs.json"),
    protectedFile: path.join(fixture, "protected.json")
};
app.whenReady().then(async () => {
    const store = createDesktopCredentialStore({ ...paths, safeStorage });
    if (phase === "seed") {
        assert.equal(store.status().hasPhpSession, false);
        store.setSession({ cookie });
        assert.equal(fs.existsSync(paths.protectedFile), false);
        assert.equal(store.status().canProtect, true, "Native protected storage is unavailable.");
        const remembered = await store.remember(true);
        assert.equal(remembered.ok, true, remembered.code);
        assert.equal(fs.statSync(paths.protectedFile).mode & 0o777, 0o600);
        assert.doesNotMatch(fs.readFileSync(paths.protectedFile, "utf8"), /PHPSESSID|fixture-native/);
    } else if (phase === "restart") {
        assert.equal(store.getSession().cookie === cookie, true, "The synthetic session did not survive restart.");
        assert.equal(store.clearSession().ok, true);
        assert.equal(store.getSession().cookie, "");
    } else {
        assert.equal(store.getSession().cookie, "");
        assert.equal(fs.existsSync(paths.protectedFile), false);
    }
    console.log(`macOS synthetic credential-store phase passed: ${phase}`);
    app.exit(0);
}).catch((error) => {
    console.error(error.message);
    app.exit(1);
});
