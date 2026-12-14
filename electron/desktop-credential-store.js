const fs = require("node:fs");
const { createHash } = require("node:crypto");
const path = require("node:path");

const SECRET_KEYS = ["cookie", "medusaJwt", "medusaPublishableKey"];
const PROTECTED_LINUX_BACKENDS = new Set(["gnome_libsecret", "kwallet", "kwallet5", "kwallet6"]);

function withoutSecrets(record) {
    const clean = { ...record };
    for (const key of SECRET_KEYS) {
        delete clean[key];
    }
    delete clean.secretsEncrypted;
    return clean;
}

function credentialsFrom(record) {
    return Object.fromEntries(SECRET_KEYS.map((key) => [
        key, typeof record?.[key] === "string" ? record[key] : ""
    ]));
}

const SESSION_PREFERENCE_KEYS = [
    "modelIdsText", "modelIdCatalog", "batchProgress", "manualRetryIdsText",
    "mmfUsername", "mmfAccountId", "sessionCapturedAt"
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

function writePrivateText(file, content) {
    const folder = path.dirname(file);
    const stage = fs.mkdtempSync(path.join(folder, ".settings-"));
    const pending = path.join(stage, "pending");
    try {
        const handle = fs.openSync(pending, "wx", 0o600);
        try {
            fs.writeFileSync(handle, content, "utf8");
            fs.fsyncSync(handle);
        } finally {
            fs.closeSync(handle);
        }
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

function writePrivateRecord(file, record) {
    writePrivateText(file, JSON.stringify(record, null, 2));
}

function createDesktopCredentialStore({
    legacyFile,
    preferencesFile,
    protectedFile,
    safeStorage,
    platform = process.platform,
    write = writePrivateRecord
}) {
    let active;
    let cleared = false;

    function protectionAvailable() {
        try {
            return safeStorage.isEncryptionAvailable() && (platform !== "linux"
                || PROTECTED_LINUX_BACKENDS.has(safeStorage.getSelectedStorageBackend()));
        } catch (_error) {
            return false;
        }
    }

    function getPreferences() {
        return withoutSecrets(readRecord(preferencesFile) ?? readRecord(legacyFile) ?? {});
    }

    function savePreferences(preferences) {
        write(preferencesFile, withoutSecrets(preferences));
    }

    function decryptProtected(record) {
        if (record.version !== 1 || typeof record.ciphertext !== "string" || !protectionAvailable()) {
            throw new Error("Protected storage unavailable");
        }
        const decoded = JSON.parse(safeStorage.decryptString(Buffer.from(record.ciphertext, "base64")));
        return credentialsFrom(decoded);
    }

    function protectedCredentials() {
        const record = readRecord(protectedFile);
        return record ? decryptProtected(record) : null;
    }

    function getSession() {
        if (cleared || active) {
            return credentialsFrom(active);
        }
        try {
            return credentialsFrom(protectedCredentials());
        } catch (_error) {
            return credentialsFrom(null);
        }
    }

    function setSession(credentials) {
        active = credentialsFrom(credentials);
        cleared = false;
    }

    function status() {
        let legacy = "none";
        let remembered = "none";
        try {
            const values = Object.values(credentialsFrom(readRecord(legacyFile))).filter(Boolean);
            if (values.length) {
                legacy = values.some((value) => !value.startsWith("enc:")) ? "plaintext" : "encrypted";
            }
        } catch (_error) {
            legacy = "unreadable";
        }
        try {
            remembered = protectedCredentials() ? "available" : "none";
        } catch (_error) {
            remembered = "unreadable";
        }
        const session = getSession();
        return {
            legacy,
            remembered,
            canProtect: protectionAvailable(),
            hasPhpSession: /(?:^|;\s*)PHPSESSID=[^;\s]/i.test(session.cookie),
            hasCfClearance: /(?:^|;\s*)cf_clearance=[^;\s]/i.test(session.cookie),
            hasMedusaJwt: Boolean(session.medusaJwt),
            hasPublishableKey: Boolean(session.medusaPublishableKey)
        };
    }

    function saveProtected(credentials) {
        const expected = JSON.stringify(credentials);
        const encrypted = safeStorage.encryptString(expected);
        if (safeStorage.decryptString(encrypted) !== expected) {
            throw new Error("Protected storage verification failed");
        }
        write(protectedFile, { version: 1, ciphertext: encrypted.toString("base64") });
        if (JSON.stringify(protectedCredentials()) !== expected) {
            throw new Error("Protected storage readback failed");
        }
    }

    function remember(confirmed) {
        if (confirmed !== true) {
            return { ok: false, code: "consent-required" };
        }
        const credentials = getSession();
        if (!Object.values(credentials).some(Boolean)) {
            return { ok: false, code: "session-missing" };
        }
        if (!protectionAvailable()) {
            return { ok: false, code: "protected-unavailable" };
        }
        try {
            // A locked or corrupt remembered session requires explicit removal.
            protectedCredentials();
            saveProtected(credentials);
            return { ok: true };
        } catch (_error) {
            return { ok: false, code: "protected-write-failed" };
        }
    }

    function removeLegacy(confirmed) {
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

    function migrateLegacy(confirmed) {
        if (confirmed !== true) {
            return { ok: false, code: "consent-required" };
        }
        if (!protectionAvailable()) {
            return { ok: false, code: "protected-unavailable" };
        }

        try {
            const old = readRecord(legacyFile);
            const credentials = credentialsFrom(old);
            if (!Object.values(credentials).some(Boolean)) {
                return { ok: false, code: "legacy-missing" };
            }
            for (const key of SECRET_KEYS) {
                if (credentials[key].startsWith("enc:")) {
                    credentials[key] = safeStorage.decryptString(Buffer.from(credentials[key].slice(4), "base64"));
                }
            }

            // After an interruption a verified protected copy can already exist.
            // Never replace a different saved session with older credentials.
            const saved = protectedCredentials();
            if (saved && JSON.stringify(saved) !== JSON.stringify(credentials)) {
                return { ok: false, code: "different-session-saved" };
            }
            if (!saved) {
                saveProtected(credentials);
            }
            if (JSON.stringify(readRecord(legacyFile)) !== JSON.stringify(old)) {
                return { ok: false, code: "legacy-changed" };
            }
            write(legacyFile, withoutSecrets(old));
            setSession(credentials);
            return { ok: true };
        } catch (_error) {
            return { ok: false, code: "migration-incomplete" };
        }
    }

    function clearSession() {
        active = undefined;
        cleared = true;
        try {
            fs.rmSync(protectedFile, { force: true });
            return { ok: true };
        } catch (_error) {
            return { ok: false, code: "protected-removal-failed" };
        }
    }

    return { getPreferences, savePreferences, getSession, setSession, status, remember, removeLegacy, migrateLegacy, clearSession };
}

module.exports = { createDesktopCredentialStore, withoutSecrets, writePrivateRecord, writePrivateText, credentialScope, scopePreferences };
