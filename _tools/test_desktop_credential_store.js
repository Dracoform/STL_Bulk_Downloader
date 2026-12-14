const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");
const test = require("node:test");
const { createDesktopCredentialStore, writePrivateRecord, credentialScope, scopePreferences } = require("../electron/desktop-credential-store");

const fixture = { cookie: "PHPSESSID=fixture; cf_clearance=fixture", medusaJwt: "fixture-bearer", medusaPublishableKey: "fixture-key" };
const empty = { cookie: "", medusaJwt: "", medusaPublishableKey: "" };

function setup(t, overrides = {}) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "stl-credential-fixture-"));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const legacyFile = path.join(dir, "legacy.json");
    const preferencesFile = path.join(dir, "preferences.json");
    const protectedFile = path.join(dir, "credentials.json");
    const key = crypto.randomBytes(32);
    const safeStorage = {
        isEncryptionAvailable: () => true,
        getSelectedStorageBackend: () => "gnome_libsecret",
        encryptString(value) {
            const iv = crypto.randomBytes(12);
            const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
            const encrypted = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
            return Buffer.concat([iv, cipher.getAuthTag(), encrypted]);
        },
        decryptString(value) {
            const decipher = crypto.createDecipheriv("aes-256-gcm", key, value.subarray(0, 12));
            decipher.setAuthTag(value.subarray(12, 28));
            return Buffer.concat([decipher.update(value.subarray(28)), decipher.final()]).toString("utf8");
        },
        ...overrides.safeStorage
    };
    const make = (write) => createDesktopCredentialStore({
        legacyFile, preferencesFile, protectedFile, safeStorage, platform: "linux", write,
        sessionOnly: overrides.sessionOnly
    });
    const createLegacy = () => {
        const content = JSON.stringify({ ...fixture, downloadRoot: "/fixture-library" });
        fs.writeFileSync(legacyFile, content);
        return content;
    };
    return { dir, legacyFile, preferencesFile, protectedFile, make, createLegacy };
}

test("fresh installs start memory-only and ordinary preferences cannot persist secrets", (t) => {
    const f = setup(t);
    const store = f.make();
    assert.equal(store.status().legacy, "none");
    assert.deepEqual(store.getSession(), empty);
    store.setSession(fixture);
    store.savePreferences({ ...fixture, downloadRoot: "/new" });
    assert.deepEqual(store.getPreferences(), { downloadRoot: "/new" });
    assert.deepEqual(store.getSession(), fixture);
    assert.deepEqual(f.make().getSession(), empty);
    assert.equal(fs.existsSync(f.protectedFile), false);
});

test("detection and declined consent never reuse, rewrite or expose legacy credentials", (t) => {
    const f = setup(t);
    const before = f.createLegacy();
    const store = f.make();
    assert.equal(store.status().legacy, "plaintext");
    assert.equal(store.status().hasPhpSession, false);
    assert.doesNotMatch(JSON.stringify(store.status()), /fixture-bearer|fixture-key/);
    assert.deepEqual(store.getSession(), empty);
    assert.equal(store.migrateLegacy(false).code, "consent-required");
    store.savePreferences({ ...store.getPreferences(), downloadRoot: "/changed" });
    assert.equal(fs.readFileSync(f.legacyFile, "utf8"), before);
    assert.equal(fs.existsSync(f.protectedFile), false);
});

test("confirmed migration verifies protected storage before removing legacy entries", (t) => {
    const f = setup(t);
    f.createLegacy();
    const store = f.make();
    assert.deepEqual(store.migrateLegacy(true), { ok: true });
    assert.equal(store.status().legacy, "none");
    assert.deepEqual(f.make().getSession(), fixture);
    assert.deepEqual(f.make().getPreferences(), { downloadRoot: "/fixture-library" });
    for (const file of [f.protectedFile, f.legacyFile]) {
        assert.doesNotMatch(fs.readFileSync(file, "utf8"), /PHPSESSID|fixture-bearer|fixture-key/);
        if (process.platform !== "win32") {
            assert.equal(fs.statSync(file).mode & 0o777, 0o600);
        }
    }
});

test("unavailable encryption and basic_text allow memory-only use without migrating", (t) => {
    for (const safeStorage of [{ isEncryptionAvailable: () => false }, {
        getSelectedStorageBackend: () => "basic_text",
        encryptString: () => assert.fail("basic_text encryption attempted")
    }]) {
        const f = setup(t, { safeStorage });
        const before = f.createLegacy();
        const store = f.make();
        assert.equal(store.migrateLegacy(true).code, "protected-unavailable");
        store.setSession(fixture);
        assert.equal(store.remember(true).code, "protected-unavailable");
        assert.deepEqual(store.getSession(), fixture);
        assert.equal(fs.readFileSync(f.legacyFile, "utf8"), before);
        assert.equal(fs.existsSync(f.protectedFile), false);
    }
});

test("failed encryption verification and failed protected write leave legacy bytes untouched", (t) => {
    const weak = setup(t, { safeStorage: { decryptString: () => "fixture-corruption" } });
    const weakBefore = weak.createLegacy();
    assert.equal(weak.make().migrateLegacy(true).code, "migration-incomplete");
    assert.equal(fs.readFileSync(weak.legacyFile, "utf8"), weakBefore);
    assert.equal(fs.existsSync(weak.protectedFile), false);
    const f = setup(t);
    const before = f.createLegacy();
    const denied = f.make(() => { throw new Error("fixture write failure"); });
    assert.equal(denied.migrateLegacy(true).code, "migration-incomplete");
    assert.equal(fs.readFileSync(f.legacyFile, "utf8"), before);
    assert.equal(fs.existsSync(f.protectedFile), false);
});

test("interruption after protected publication preserves the legacy record and permits retry", (t) => {
    const f = setup(t);
    const before = f.createLegacy();
    const interrupted = f.make((file, record) => {
        if (file === f.legacyFile) {
            throw new Error("fixture interruption");
        }
        writePrivateRecord(file, record);
    });
    assert.equal(interrupted.migrateLegacy(true).code, "migration-incomplete");
    assert.equal(fs.readFileSync(f.legacyFile, "utf8"), before);
    assert.doesNotMatch(fs.readFileSync(f.protectedFile, "utf8"), /fixture-bearer/);
    const retry = f.make();
    assert.deepEqual(retry.migrateLegacy(true), { ok: true });
    assert.equal(retry.status().legacy, "none");
    assert.deepEqual(retry.getSession(), fixture);
});

test("locked ciphertext survives preference writes and explicit removal affects only legacy entries", (t) => {
    let locked = false;
    const f = setup(t, { safeStorage: { isEncryptionAvailable: () => !locked } });
    f.createLegacy();
    const store = f.make();
    store.setSession(fixture);
    assert.equal(store.remember(false).code, "consent-required");
    assert.deepEqual(store.remember(true), { ok: true });
    const before = fs.readFileSync(f.protectedFile, "utf8");
    locked = true;
    const restarted = f.make();
    assert.equal(restarted.status().remembered, "unreadable");
    assert.equal(restarted.removeLegacy(false).code, "consent-required");
    restarted.savePreferences({ downloadRoot: "/new" });
    assert.deepEqual(restarted.removeLegacy(true), { ok: true });
    assert.equal(fs.readFileSync(f.protectedFile, "utf8"), before);
    assert.equal(restarted.status().legacy, "none");
});

test("an account replacement swaps the full in-memory credential set and isolates catalog preferences", (t) => {
    const f = setup(t);
    const store = f.make();
    store.setSession(fixture);
    const a = credentialScope(store.getSession());
    const preferences = { catalogScope: a, modelIdsText: "123", modelIdCatalog: [{ id: "123" }],
        batchProgress: { completedIds: ["123"] }, mmfAccountId: "123", mmfUsername: "fixture-a", downloadRoot: "/local" };
    const defaults = { modelIdsText: "", modelIdCatalog: [], batchProgress: { completedIds: [] }, mmfAccountId: "", mmfUsername: "" };
    assert.deepEqual(scopePreferences(preferences, defaults, a).modelIdCatalog, [{ id: "123" }]);
    store.setSession({ cookie: "PHPSESSID=fixture-b; cf_clearance=fixture-new" });
    assert.equal(store.getSession().medusaJwt, "");
    assert.equal(store.getSession().medusaPublishableKey, "");
    const b = credentialScope(store.getSession());
    assert.notEqual(a, b);
    const isolated = scopePreferences(preferences, defaults, b);
    assert.deepEqual(isolated.modelIdCatalog, []);
    assert.deepEqual(isolated.batchProgress.completedIds, []);
    assert.equal(isolated.mmfUsername, "");
    assert.equal(isolated.downloadRoot, "/local");
    assert.equal(isolated.catalogScope, undefined);
});

test("macOS memory-only status leaves Keychain unopened until an explicit remember action", (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "stl-macos-vault-fixture-"));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    let checks = 0;
    const store = createDesktopCredentialStore({
        legacyFile: path.join(dir, "legacy.json"),
        preferencesFile: path.join(dir, "preferences.json"),
        protectedFile: path.join(dir, "protected.json"),
        platform: "darwin",
        safeStorage: {
            isEncryptionAvailable() {
                checks++;
                return false;
            }
        }
    });
    assert.equal(store.status().protectionAvailable, null);
    store.setSession(fixture);
    assert.equal(store.status().hasPhpSession, true);
    assert.equal(checks, 0);
    assert.equal(store.remember(true).code, "protected-unavailable");
    assert.equal(store.status().protectionAvailable, false);
    assert.equal(checks, 1);
});

test("an explicitly session-only store leaves existing protected and legacy records untouched", (t) => {
    const f = setup(t, {
        sessionOnly: true,
        safeStorage: {
            isEncryptionAvailable() { assert.fail("Session-only startup probed the Keychain"); }
        }
    });
    const legacy = f.createLegacy();
    fs.writeFileSync(f.protectedFile, "fixture protected record");
    const store = f.make();

    assert.equal(store.status().sessionOnly, true);
    assert.deepEqual(store.getSession(), empty);
    assert.deepEqual(store.getPreferences(), {});
    store.setSession(fixture);
    assert.equal(store.status().hasPhpSession, true);
    assert.equal(store.remember(true).code, "session-only");
    assert.equal(store.migrateLegacy(true).code, "session-only");
    assert.equal(store.clearSession().ok, true);
    assert.deepEqual(store.getSession(), empty);
    assert.equal(fs.readFileSync(f.protectedFile, "utf8"), "fixture protected record");
    assert.equal(fs.readFileSync(f.legacyFile, "utf8"), legacy);
});
