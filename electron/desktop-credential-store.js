const fs = require("node:fs");
const { createHash, randomUUID } = require("node:crypto");
const path = require("node:path");

const SECRET_KEYS = ["cookie", "medusaJwt", "medusaPublishableKey"];
const PROTECTED_LINUX_BACKENDS = new Set(["gnome_libsecret", "kwallet", "kwallet5", "kwallet6"]);

function withoutSecrets(record) {
    const clean = { ...record };
    for (const key of SECRET_KEYS) {
        delete clean[key];
    }
    delete clean.secretsEncrypted;
    delete clean.credentialMigration;
    return clean;
}

function credentialsFrom(record) {
    return Object.fromEntries(SECRET_KEYS.map((key) => [
        key, typeof record?.[key] === "string" ? record[key] : ""
    ]));
}

function assertCredentialShape(record) {
    if (record === null) return;
    if (typeof record !== "object" || Array.isArray(record)
        || SECRET_KEYS.some((key) => Object.hasOwn(record, key) && typeof record[key] !== "string")) {
        throw new Error("Invalid credential record");
    }
}

const SESSION_PREFERENCE_KEYS = [
    "modelIdsText", "modelIdCatalog", "batchProgress", "manualRetryIdsText",
    "mmfUsername", "mmfAccountId", "mmfSessionBlock", "sessionCapturedAt"
];

function credentialScope(credentials) {
    const values = credentialsFrom(credentials);
    if (!values.cookie) {
        return "";
    }
    return createHash("sha256").update(JSON.stringify(values)).digest("hex");
}

function scopePreferences(preferences, defaults, scope) {
    const scoped = { ...preferences };
    delete scoped.catalogScope;
    // Legacy catalogs have no account binding. Keep a plain manual list only
    // when it contains no stored catalog or completion history and no session exists.
    if (preferences.catalogScope !== scope) {
        const manualIds = !scope && !preferences.catalogScope && !preferences.modelIdCatalog?.length
            && !preferences.batchProgress?.completedIds?.length ? scoped.modelIdsText : undefined;
        for (const key of SESSION_PREFERENCE_KEYS) {
            scoped[key] = defaults[key];
        }
        if (typeof manualIds === "string") {
            scoped.modelIdsText = manualIds;
        }
    }
    return scoped;
}

function readRecord(file) {
    let content;
    try {
        content = fs.readFileSync(file, "utf8");
    } catch (error) {
        if (error.code === "ENOENT") {
            return null;
        }
        throw error;
    }
    const result = JSON.parse(content);
    if (!result || typeof result !== "object" || Array.isArray(result)) {
        throw new Error("Invalid settings record");
    }
    return result;
}

function writePrivateText(file, content, beforeReplace) {
    const folder = path.dirname(file);
    const stage = fs.mkdtempSync(path.join(folder, ".settings-"));
    const pending = path.join(stage, "pending");
    try {
        const handle = fs.openSync(pending, "wx", 0o600);
        try {
            fs.writeFileSync(handle, content, "utf8");
            try {
                fs.fsyncSync(handle);
            } catch (error) {
                // Windows can deny FlushFileBuffers with EPERM (runner
                // volumes under managed/AV filtering do this); the
                // staged-rename publication below does not depend on it.
                // The fsync remains mandatory on POSIX.
                if (!(process.platform === "win32" && error.code === "EPERM")) throw error;
            }
        } finally {
            fs.closeSync(handle);
        }
        beforeReplace?.();
        fs.renameSync(pending, file);
        if (process.platform !== "win32") {
            const directory = fs.openSync(folder, "r");
            try {
                fs.fsyncSync(directory);
            } finally {
                fs.closeSync(directory);
            }
        }
    } finally {
        fs.rmSync(stage, { recursive: true, force: true });
    }
}

function writePrivateRecord(file, record, beforeReplace) {
    writePrivateText(file, JSON.stringify(record, null, 2), beforeReplace);
}

function createDesktopCredentialStore({
    legacyFile,
    preferencesFile,
    protectedFile,
    safeStorage,
    platform = process.platform,
    sessionOnly = false,
    write = writePrivateRecord
}) {
    let active;
    let initialized = false;
    let lastProtectionCheck;
    const revokedFile = `${protectedFile}.revoked`;

    function isRevoked() {
        // Any readable marker, including one damaged after publication,
        // prevents automatic activation of the old ciphertext.
        try {
            fs.lstatSync(revokedFile);
            return true;
        } catch (error) {
            if (error.code === "ENOENT") return false;
            throw error;
        }
    }

    function selectedStorageBackend() {
        return typeof safeStorage.getSelectedStorageBackend === "function"
            ? safeStorage.getSelectedStorageBackend()
            : "";
    }

    function backendProtected() {
        return platform !== "linux" || PROTECTED_LINUX_BACKENDS.has(selectedStorageBackend());
    }

    // Electron deprecated the synchronous safeStorage.isEncryptionAvailable().
    // The availability probe is therefore asynchronous wherever the flow can
    // await it, and the deprecated synchronous call is only kept for bundled
    // Electron versions that predate the async API (the shipped version has
    // the async API, so the deprecated call never runs there).
    async function refreshProtectionCheck() {
        try {
            if (typeof safeStorage.isAsyncEncryptionAvailable === "function") {
                lastProtectionCheck = Boolean(await safeStorage.isAsyncEncryptionAvailable() && backendProtected());
            } else if (typeof safeStorage.isEncryptionAvailable === "function") {
                lastProtectionCheck = Boolean(safeStorage.isEncryptionAvailable() && backendProtected());
            } else {
                lastProtectionCheck = false;
            }
        } catch (_error) {
            // A failing probe is treated as "protection unavailable"; callers
            // report protected-unavailable instead of writing plaintext.
            lastProtectionCheck = false;
        }
        return lastProtectionCheck;
    }

    // Synchronous availability gate for read paths (decrypting existing
    // ciphertext, status reporting). When the async API exists it is
    // authoritative once resolved; before that, the non-deprecated backend
    // check decides. This never silently downgrades to plaintext storage:
    // it only gates decryption attempts, whose failures are already handled
    // as unavailable/locked by the callers.
    function protectionAvailable() {
        if (typeof safeStorage.isAsyncEncryptionAvailable === "function") {
            return lastProtectionCheck !== false && backendProtected();
        }
        if (typeof safeStorage.isEncryptionAvailable !== "function") {
            return false;
        }
        try {
            return Boolean(safeStorage.isEncryptionAvailable() && backendProtected());
        } catch (_error) {
            return false;
        }
    }

    function getPreferences() {
        return withoutSecrets(readRecord(preferencesFile) ?? (sessionOnly ? {} : readRecord(legacyFile)) ?? {});
    }

    function savePreferences(preferences) {
        const record = withoutSecrets(preferences);
        try {
            write(preferencesFile, record);
        } catch (error) {
            // If publication committed, let the caller install the corresponding revision.
            if (JSON.stringify(readRecord(preferencesFile)) !== JSON.stringify(record)) throw error;
        }
    }

    function decryptProtected(record) {
        if (![1, 2].includes(record.version) || typeof record.ciphertext !== "string" || !protectionAvailable()) {
            throw new Error("Protected storage unavailable");
        }
        const decoded = JSON.parse(safeStorage.decryptString(Buffer.from(record.ciphertext, "base64")));
        return credentialsFrom(decoded);
    }

    function migrationCommitted(record) {
        if (typeof record.migration !== "string") return false;
        const legacy = readRecord(legacyFile);
        return legacy?.credentialMigration === record.migration
            && SECRET_KEYS.every((key) => !Object.hasOwn(legacy, key));
    }

    function protectedCredentials() {
        const record = readRecord(protectedFile);
        if (!record || isRevoked()) return null;
        const credentials = decryptProtected(record);
        return record.version === 2 && !migrationCommitted(record) ? null : credentials;
    }

    function getSession() {
        if (!initialized && !sessionOnly) {
            initialized = true;
            try {
                active = protectedCredentials();
            } catch (_error) {
                active = null;
            }
        }
        return credentialsFrom(active);
    }

    function setSession(credentials) {
        active = credentialsFrom(credentials);
        initialized = true;
    }

    function status() {
        if (sessionOnly) {
            return {
                legacy: "none", remembered: "none", canProtect: false, protectionAvailable: null,
                sessionOnly: true, ...sessionFlags()
            };
        }
        let legacy = "none";
        let remembered = "none";
        try {
            const record = readRecord(legacyFile);
            assertCredentialShape(record);
            const values = Object.values(credentialsFrom(record)).filter(Boolean);
            if (values.length) {
                legacy = values.some((value) => !value.startsWith("enc:")) ? "plaintext" : "encrypted";
            }
        } catch (_error) {
            legacy = "unreadable";
        }
        try {
            const protectedRecord = readRecord(protectedFile);
            if (protectedRecord) {
                remembered = isRevoked() ? "revoked" : protectedCredentials() ? "available" : "incomplete";
            }
        } catch (_error) {
            remembered = "unreadable";
        }
        return {
            legacy,
            remembered,
            // Querying Keychain may block on a system prompt. On macOS,
            // leave availability unchecked until an opted-in store is used.
            canProtect: platform === "darwin"
                ? typeof safeStorage.isAsyncEncryptionAvailable === "function"
                : protectionAvailable(),
            protectionAvailable: lastProtectionCheck ?? null,
            ...sessionFlags()
        };
    }

    function sessionFlags() {
        const session = getSession();
        return {
            hasPhpSession: /(?:^|;\s*)PHPSESSID=[^;\s]/i.test(session.cookie),
            hasCfClearance: /(?:^|;\s*)cf_clearance=[^;\s]/i.test(session.cookie),
            hasMedusaJwt: Boolean(session.medusaJwt),
            hasPublishableKey: Boolean(session.medusaPublishableKey)
        };
    }

    function encryptedRecord(credentials, migration) {
        const expected = JSON.stringify(credentials);
        const encrypted = safeStorage.encryptString(expected);
        if (safeStorage.decryptString(encrypted) !== expected) {
            throw new Error("Protected storage verification failed");
        }
        return migration
            ? { version: 2, migration, ciphertext: encrypted.toString("base64") }
            : { version: 1, ciphertext: encrypted.toString("base64") };
    }

    function saveProtected(credentials) {
        // Stage and verify remember writes without touching the old committed file.
        const dir = fs.mkdtempSync(path.join(path.dirname(protectedFile), ".remember-"));
        const pending = path.join(dir, "pending");
        try {
            write(pending, encryptedRecord(credentials));
            const candidate = readRecord(pending);
            if (JSON.stringify(decryptProtected(candidate)) !== JSON.stringify(credentials)) {
                throw new Error("Protected storage readback failed");
            }
            writePrivateRecord(protectedFile, candidate);
        } catch (error) {
            const saved = protectedCredentials();
            if (JSON.stringify(saved) !== JSON.stringify(credentials)) throw error;
        } finally {
            try {
                fs.rmSync(dir, { recursive: true, force: true });
            } catch (_error) {
                // Staging contains only ciphertext. Cleanup cannot undo publication.
            }
        }
    }

    async function remember(confirmed) {
        if (sessionOnly) return { ok: false, code: "session-only" };
        if (confirmed !== true) {
            return { ok: false, code: "consent-required" };
        }
        const credentials = getSession();
        if (!Object.values(credentials).some(Boolean)) {
            return { ok: false, code: "session-missing" };
        }
        if (!(await refreshProtectionCheck())) {
            return { ok: false, code: "protected-unavailable" };
        }
        try {
            if (isRevoked()) return { ok: false, code: "protected-clear-pending" };
            // A locked or corrupt remembered session requires explicit removal.
            protectedCredentials();
            saveProtected(credentials);
            return { ok: true };
        } catch (_error) {
            return { ok: false, code: "protected-write-failed" };
        }
    }

    function removeLegacy(confirmed) {
        if (sessionOnly) return { ok: false, code: "session-only" };
        if (confirmed !== true) {
            return { ok: false, code: "consent-required" };
        }
        try {
            const old = readRecord(legacyFile);
            if (old && SECRET_KEYS.some((key) => Object.hasOwn(old, key))) {
                write(legacyFile, withoutSecrets(old));
            }
            return { ok: true };
        } catch (_error) {
            return { ok: false, code: "legacy-removal-failed" };
        }
    }

    async function migrateLegacy(confirmed) {
        if (sessionOnly) return { ok: false, code: "session-only" };
        if (confirmed !== true) {
            return { ok: false, code: "consent-required" };
        }
        if (!(await refreshProtectionCheck())) {
            return { ok: false, code: "protected-unavailable" };
        }

        try {
            if (isRevoked()) return { ok: false, code: "protected-clear-pending" };
            const snapshot = fs.readFileSync(legacyFile);
            const old = JSON.parse(snapshot.toString("utf8"));
            assertCredentialShape(old);
            const credentials = credentialsFrom(old);
            if (!Object.values(credentials).some(Boolean)) {
                return { ok: false, code: "legacy-missing" };
            }
            for (const key of SECRET_KEYS) {
                if (credentials[key].startsWith("enc:")) {
                    credentials[key] = safeStorage.decryptString(Buffer.from(credentials[key].slice(4), "base64"));
                }
            }

            const saved = protectedCredentials();
            if (saved && JSON.stringify(saved) !== JSON.stringify(credentials)) {
                return { ok: false, code: "different-session-saved" };
            }
            // Only the matching legacy replacement can commit a pending record,
            // including when the app is interrupted immediately after that rename.
            const migration = randomUUID();
            if (!saved) {
                const pending = encryptedRecord(credentials, migration);
                write(protectedFile, pending);
                const stored = readRecord(protectedFile);
                if (stored?.migration !== migration ||
                    JSON.stringify(decryptProtected(stored)) !== JSON.stringify(credentials)) {
                    throw new Error("Protected storage readback failed");
                }
            }
            const verifySnapshot = () => {
                if (!fs.readFileSync(legacyFile).equals(snapshot) ||
                    (!saved && readRecord(protectedFile)?.migration !== migration)) {
                    const error = new Error("Legacy settings changed");
                    error.code = "legacy-changed";
                    throw error;
                }
            };
            verifySnapshot();
            try {
                write(legacyFile, { ...withoutSecrets(old), credentialMigration: migration }, verifySnapshot);
            } catch (error) {
                if (!migrationCommitted({ migration })) throw error;
            }

            if (!saved) {
                // The marker is already committed. A failed finalization leaves
                // a recoverable version 2 record and the same effective session.
                try {
                    saveProtected(credentials);
                } catch (_error) {
                    // The marker and verified ciphertext are sufficient to reopen.
                }
            }
            setSession(credentials);
            return { ok: true };
        } catch (error) {
            return { ok: false, code: error.code === "legacy-changed" ? error.code
                : error.code === "ENOENT" ? "legacy-missing" : "migration-incomplete" };
        }
    }

    function clearSession() {
        setSession(null);
        if (sessionOnly) return { ok: true };
        let revoked = false;
        try {
            writePrivateRecord(revokedFile, { version: 1 });
            revoked = true;
        } catch (_error) {
            // A successful deletion still clears protected storage. Report any
            // remaining copy separately when the marker cannot be written.
        }
        try {
            fs.rmSync(protectedFile, { force: true });
        } catch (_error) {
            return { ok: false, code: "protected-removal-failed", revoked };
        }
        try {
            fs.rmSync(revokedFile, { force: true });
            return { ok: true };
        } catch (_error) {
            return { ok: false, code: "revocation-marker-retained", revoked: true };
        }
    }

    return { getPreferences, savePreferences, getSession, setSession, status, remember, removeLegacy, migrateLegacy, clearSession };
}

module.exports = { createDesktopCredentialStore, withoutSecrets, writePrivateRecord, writePrivateText, credentialScope, scopePreferences };
