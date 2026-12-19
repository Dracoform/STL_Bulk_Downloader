const { app, BrowserWindow, ipcMain, dialog, shell, safeStorage } = require("electron");
const path = require("path");
const { pathToFileURL } = require("node:url");
const { createDesktopCredentialStore, withoutSecrets, credentialScope, scopePreferences, writePrivateRecord, writePrivateText } = require("./desktop-credential-store");
const { createDesktopIpcRegistrar, protectDesktopNavigation } = require("./desktop-ipc");
const fs = require("fs");
const https = require("https");
const { classifyAccountCheck, sessionResult } = require("./session-check");
const { scrubMetadata } = require("./mmf-metadata");
const { createMmfJsonTransport } = require("./mmf-json-transport");
const { createWorkflowLogFilter } = require("./workflow-diagnostics");
const { createFolderGrants } = require("./folder-grants");
const { normalizeNativePath } = require("./native-path");
const { createDownloadHistory } = require("./download-history");
const layout = require("./archive-layout");
const { ORIGINALS_DIRECTORY, MODEL_ID } = require("./mmf-originals");
const { createOriginalsOutcomes } = require("./originals-outcomes");
const { stopProcessGroup, waitForProcessClose } = require("./workflow-process");
const { buildWorkflowEnvironment, writeWorkflowCredential } = require("./workflow-environment");
const {
    runCommand,
    firstLine,
    isExecutableFile,
    findUnixCommandFallback,
    whereCommand,
    checkBash
} = require("./bash-resolver");
const { resolveUnzip } = require("./unzip-resolver");
const { spawn, spawnSync } = require("child_process");
const {
    openMmfLoginWindow,
    closeMmfLoginWindow,
    captureMmfSession,
    clearMmfBrowserSession
} = require("./mmf-auth");
const { createSessionWork, waitForSessionDelay } = require("./session-work");
const { resolveOwnCatalog, extractMmfCustomerProfile, createCatalogCache, resolveCreatorIndex } = require("./mmf-catalog");
const { CUSTOMER_PROFILE_URL, requestMmfJson, scopedCookieHeader } = require("./mmf-request-policy");

const isWindows = process.platform === "win32";
const isMac = process.platform === "darwin";
const sessionOnly = process.env.MMF_SESSION_ONLY === "1";
// Startup smoke (CI release gate): run the production main process and
// report whether the application reaches its main window without uncaught
// exceptions. Activated only through MMF_MAIN_STARTUP_SMOKE=1.
const startupSmoke = process.env.MMF_MAIN_STARTUP_SMOKE === "1";
const startupSmokeReportPath = process.env.MMF_STARTUP_SMOKE_REPORT || "";
const startupSmokeReport = { ready: false, uncaughtException: null, unhandledRejection: null, rendererError: null, consoleErrors: [] };
function writeStartupSmokeReport() {
    if (!startupSmokeReportPath) return;
    try {
        fs.mkdirSync(path.dirname(startupSmokeReportPath), { recursive: true });
        fs.writeFileSync(startupSmokeReportPath, JSON.stringify(startupSmokeReport));
    } catch (_error) { /* the smoke harness also enforces a timeout */ }
}
if (startupSmoke) {
    process.on("uncaughtException", (error) => {
        startupSmokeReport.uncaughtException = String((error && error.message) || error);
        writeStartupSmokeReport();
        app.exit(1);
    });
    process.on("unhandledRejection", (error) => {
        startupSmokeReport.unhandledRejection = String((error && error.message) || error);
        writeStartupSmokeReport();
    });
    const smokeProfile = process.env.MMF_SMOKE_PROFILE;
    if (smokeProfile) {
        try {
            fs.mkdirSync(smokeProfile, { recursive: true });
            app.setPath("userData", smokeProfile);
            app.setPath("cache", path.join(smokeProfile, "Cache"));
            app.setPath("sessionData", path.join(smokeProfile, "SessionData"));
        } catch (_error) { /* fall back to defaults */ }
    }
    setTimeout(() => {
        if (!startupSmokeReport.ready) {
            startupSmokeReport.uncaughtException = startupSmokeReport.uncaughtException
                || "startup smoke timeout: the main window did not finish loading";
            writeStartupSmokeReport();
            app.exit(1);
        }
    }, 45000);
}
const APP_STORAGE_DIR = "MyMiniFactoryBulkDownloader";

let mainWindow = null;
let activeRun = null;
let runCounter = 0;
let sessionRevision = 0;
let logoutInProgress = false;
let sessionBlockReason = "";
const sessionWork = createSessionWork();
// Per-session catalog cache: switching creators within one authenticated
// session reuses an already-loaded catalog instead of re-fetching it.
const catalogCache = createCatalogCache();
const requestJson = createMmfJsonTransport(https);
const folderGrants = createFolderGrants();

// Workspace trust model: the configured workspace (manual entry or picker —
// both equally valid) is established through trusted application-level user
// interaction and validated in the main process before every use. The picker
// is a convenience, not an authorization ritual. Validation enforces: absolute
// canonical path, existing real directory (no links/junctions at the top
// level), writability, and volume-root rejection. Paths are contained to the
// configured workspace; untrusted renderer IPC, remote content or downloaded
// metadata cannot move filesystem operations outside it.
function validateAndConfigureWorkspace(rawPath) {
    const requested = normalizeNativePath(typeof rawPath === "string" ? rawPath : "");
    if (!requested) {
        return {
            ok: false, authorized: false, writable: false, exists: false,
            message: "No workspace configured. Enter a download folder path or use Browse to select one."
        };
    }
    let physical;
    try {
        physical = folderGrants.configureWorkspace(requested);
    } catch (error) {
        if (error.code === "MMF_WORKSPACE_MISSING") {
            return {
                ok: false, authorized: false, writable: false, exists: false,
                message: `The folder does not exist: ${requested}. Create it, or select another directory.`
            };
        }
        if (error.code === "MMF_WORKSPACE_UNSAFE") {
            return {
                ok: false, authorized: false, writable: false, exists: true,
                message: "The workspace must be a dedicated folder, not a drive root. Choose or create a subfolder."
            };
        }
        return {
            ok: false, authorized: false, writable: false, exists: false,
            message: `Invalid workspace path: ${String(error && error.message ? error.message : error)}`
        };
    }
    let writable = false;
    try {
        fs.accessSync(physical, fs.constants.W_OK);
        writable = true;
    } catch (error) {
        return {
            ok: false, authorized: false, writable: false, exists: true, path: physical,
            message: `The folder is not writable (${String(error && error.code ? error.code : "access denied")}). Check the folder's file-system permissions.`
        };
    }
    try {
        folderGrants.inspectTree(physical, false);
    } catch (error) {
        return {
            ok: false, authorized: false, writable, exists: true, path: physical,
            message: `The folder failed the safety check: ${String(error && error.message ? error.message : error)}`
        };
    }
    let freeBytes;
    try {
        const stats = fs.statfsSync(physical);
        freeBytes = stats.bsize * stats.bavail;
    } catch (_error) {
        freeBytes = undefined;
    }
    return { ok: true, authorized: true, writable: true, path: physical, freeBytes };
}
const downloadHistory = createDownloadHistory(folderGrants);
const MODEL_JSON_MAX_BYTES = 16 * 1024 * 1024;

function configureStoragePaths() {
    try {
        const appDataRoot = app.getPath("appData");
        const userDataPath = path.join(appDataRoot, APP_STORAGE_DIR);
        const cachePath = path.join(userDataPath, "Cache");
        const sessionDataPath = path.join(userDataPath, "SessionData");

        fs.mkdirSync(userDataPath, { recursive: true });
        fs.mkdirSync(cachePath, { recursive: true });
        fs.mkdirSync(sessionDataPath, { recursive: true });

        app.setPath("userData", userDataPath);
        app.setPath("cache", cachePath);
        app.setPath("sessionData", sessionDataPath);
        app.commandLine.appendSwitch("disk-cache-dir", cachePath);
    } catch (_error) {
        // Ignore path override failures and let Electron use defaults.
    }
}

if (!startupSmoke) {
    configureStoragePaths();
}

const SETTINGS_FILE_NAME = "desktop-settings.json";
const CATEGORY_TAXONOMY_FILE_NAME = "categories-taxonomy.json";
const CATEGORY_TAXONOMY_RELATIVE_PATH = path.join("gui", CATEGORY_TAXONOMY_FILE_NAME);
const RATE_LIMITS = {
    metadataDelaySec: 6,
    stlFileDelaySec: 5,
    imageDelaySec: 3,
    medusaApiDelayMs: 2000,
    catalogPageDelayMs: 800,
    catalogObjectPreviewsMaxBytes: 64 * 1024 * 1024,
    catalogObjectPreviewsTimeoutMs: 180000
};

const DEFAULT_SETTINGS = {
    cookie: "",
    medusaJwt: "",
    medusaPublishableKey: "",
    modelIdsText: "",
    modelIdCatalog: [],
    mmfUsername: "",
    mmfAccountId: "",
    mmfSessionBlock: "",
    sessionCapturedAt: "",
    downloadRoot: "",
    downloadRootHistory: [],
    batchSizeSelection: "25",
    batchProgress: {
        completedIds: [],
        inProgress: false,
        inProgressIds: [],
        startedAt: "",
        lastCompletedAt: "",
        lastStatus: "idle",
        lastError: "",
        lastRunDownloadRoot: ""
    },
    testModeCheck: true,
    minFreeDiskSpaceGb: 10,
    archiveMode: false,
    // Incremental update check: when on, Step 1 refreshes metadata into
    // .fresh side files and Step 2 compares archived assets against fresh
    // metadata instead of skipping archived models outright; when off, the
    // current skip/resume behaviour is kept and no metadata is refreshed
    // unnecessarily.
    checkModelUpdates: true,
    autoBatchEnabled: false,
    autoBatchPauseMinutes: 20,
    autoBatchSubfolders: true,
    basePath: "",
    extractInPlace: true,
    jsonPath: "",
    foldersPath: "",
    namingFormat: "ID_NAME",
    maxNameLength: 80,
    catalogLoadMode: "library",
    catalogCreatorIdFilter: "",
    manualRetryIdsText: "",
    categorySelection: []
};

function getScriptRoot() {
    if (!app.isPackaged) {
        return path.join(__dirname, "..");
    }

    const unpackedPath = path.join(process.resourcesPath, "app.asar.unpacked");
    if (fs.existsSync(unpackedPath)) {
        return unpackedPath;
    }

    return process.resourcesPath;
}

function getIconPath() {
    const scriptRoot = getScriptRoot();
    const iconCandidates = isWindows
        ? ["icon.ico", "icon.png"]
        : isMac
            ? ["icon.icns", "icon.png"]
            : ["icon.png", "icon.ico"];

    for (const iconName of iconCandidates) {
        const iconPath = path.join(scriptRoot, "build", iconName);
        if (fs.existsSync(iconPath)) {
            return iconPath;
        }
    }

    return undefined;
}

function getSettingsFilePath() {
    return path.join(app.getPath("userData"), SETTINGS_FILE_NAME);
}

function sanitizeSettings(raw) {
    const source = raw && typeof raw === "object" ? raw : {};

    const maxNameLengthParsed = Number.parseInt(source.maxNameLength, 10);
    const maxNameLength = Number.isNaN(maxNameLengthParsed)
        ? DEFAULT_SETTINGS.maxNameLength
        : Math.max(10, Math.min(160, maxNameLengthParsed));

    return {
        cookie: typeof source.cookie === "string" ? source.cookie.trim() : DEFAULT_SETTINGS.cookie,
        medusaJwt: typeof source.medusaJwt === "string" ? source.medusaJwt.trim() : DEFAULT_SETTINGS.medusaJwt,
        medusaPublishableKey: typeof source.medusaPublishableKey === "string"
            ? source.medusaPublishableKey.trim()
            : DEFAULT_SETTINGS.medusaPublishableKey,
        modelIdsText: typeof source.modelIdsText === "string" ? source.modelIdsText : DEFAULT_SETTINGS.modelIdsText,
        modelIdCatalog: sanitizeModelIdCatalog(source.modelIdCatalog),
        mmfUsername: typeof source.mmfUsername === "string" ? source.mmfUsername.trim() : DEFAULT_SETTINGS.mmfUsername,
        mmfAccountId: typeof source.mmfAccountId === "string" && /^\d+$/.test(source.mmfAccountId)
            ? source.mmfAccountId : "",
        mmfSessionBlock: ["account-mismatch", "token-expired"].includes(source.mmfSessionBlock) ? source.mmfSessionBlock : "",
        sessionCapturedAt: typeof source.sessionCapturedAt === "string"
            ? source.sessionCapturedAt.trim()
            : DEFAULT_SETTINGS.sessionCapturedAt,
        downloadRoot: typeof source.downloadRoot === "string" ? cleanInputPath(source.downloadRoot) : DEFAULT_SETTINGS.downloadRoot,
        downloadRootHistory: sanitizeDownloadRootHistory(source.downloadRootHistory),
        batchSizeSelection: sanitizeBatchSizeSelection(source.batchSizeSelection),
        batchProgress: sanitizeBatchProgress(source.batchProgress),
        testModeCheck: typeof source.testModeCheck === "boolean" ? source.testModeCheck : DEFAULT_SETTINGS.testModeCheck,
        minFreeDiskSpaceGb: Number.isFinite(Number(source.minFreeDiskSpaceGb))
            ? Math.max(5, Math.min(100, Math.round(Number(source.minFreeDiskSpaceGb) / 5) * 5))
            : DEFAULT_SETTINGS.minFreeDiskSpaceGb,
        archiveMode: typeof source.archiveMode === "boolean" ? source.archiveMode : DEFAULT_SETTINGS.archiveMode,
        checkModelUpdates: typeof source.checkModelUpdates === "boolean" ? source.checkModelUpdates : DEFAULT_SETTINGS.checkModelUpdates,
        // This function rebuilds the object from a fixed key list, so anything
        // missing here is dropped on save no matter what the renderer sent.
        autoBatchEnabled: typeof source.autoBatchEnabled === "boolean"
            ? source.autoBatchEnabled
            : DEFAULT_SETTINGS.autoBatchEnabled,
        autoBatchPauseMinutes: Number.isFinite(Number(source.autoBatchPauseMinutes))
            ? Math.max(0, Math.min(240, Math.round(Number(source.autoBatchPauseMinutes))))
            : DEFAULT_SETTINGS.autoBatchPauseMinutes,
        autoBatchSubfolders: typeof source.autoBatchSubfolders === "boolean"
            ? source.autoBatchSubfolders
            : DEFAULT_SETTINGS.autoBatchSubfolders,
        basePath: typeof source.basePath === "string" ? source.basePath : DEFAULT_SETTINGS.basePath,
        extractInPlace: typeof source.extractInPlace === "boolean" ? source.extractInPlace : DEFAULT_SETTINGS.extractInPlace,
        jsonPath: typeof source.jsonPath === "string" ? source.jsonPath : DEFAULT_SETTINGS.jsonPath,
        foldersPath: typeof source.foldersPath === "string" ? source.foldersPath : DEFAULT_SETTINGS.foldersPath,
        namingFormat: source.namingFormat === "NAME_ONLY" ? "NAME_ONLY" : "ID_NAME",
        maxNameLength,
        catalogLoadMode: normalizeCatalogLoadMode(source.catalogLoadMode),
        catalogCreatorIdFilter: normalizeCreatorIdFilter(source.catalogCreatorIdFilter),
        manualRetryIdsText: typeof source.manualRetryIdsText === "string"
            ? source.manualRetryIdsText
            : DEFAULT_SETTINGS.manualRetryIdsText,
        categorySelection: sanitizeCategorySelection(source.categorySelection)
    };
}

function normalizeCatalogLoadMode(value) {
    const legacyMap = {
        owned: "listing",
        library_all: "library"
    };
    const normalized = typeof value === "string" ? value.trim() : "";
    if (legacyMap[normalized]) {
        return legacyMap[normalized];
    }

    const modes = ["listing", "library", "creator"];
    return modes.includes(normalized) ? normalized : DEFAULT_SETTINGS.catalogLoadMode;
}

function normalizeCreatorIdFilter(value) {
    if (value === undefined || value === null) {
        return "";
    }

    return String(value).trim();
}

function sanitizeModelIdCatalog(rawCatalog) {
    if (!Array.isArray(rawCatalog)) {
        return [];
    }

    const seen = new Set();
    const catalog = [];

    rawCatalog.forEach((entry) => {
        if (!entry || typeof entry !== "object") {
            return;
        }

        const id = String(entry.id || "").trim();
        if (!/^\d+$/.test(id) || seen.has(id)) {
            return;
        }

        seen.add(id);
        catalog.push({
            id,
            name: typeof entry.name === "string" ? entry.name.trim() : "",
            creatorId: entry.creatorId !== undefined && entry.creatorId !== null
                ? String(entry.creatorId).trim()
                : "",
            creatorName: typeof entry.creatorName === "string" ? entry.creatorName.trim() : "",
            creatorUsername: typeof entry.creatorUsername === "string" ? entry.creatorUsername.trim() : ""
        });
    });

    return catalog;
}

function sanitizeCategorySelection(rawSelection) {
    if (!Array.isArray(rawSelection)) {
        return [];
    }

    const merged = new Map();

    rawSelection.forEach((entry) => {
        if (!entry || typeof entry !== "object") {
            return;
        }

        const categoryId = String(entry.id || "").trim();
        if (!categoryId) {
            return;
        }

        const rawSubcategoryIds = Array.isArray(entry.subcategoryIds)
            ? entry.subcategoryIds
            : Array.isArray(entry.subcategories)
                ? entry.subcategories
                : [];

        const normalizedSubcategoryIds = [...new Set(
            rawSubcategoryIds
                .map((subcategoryId) => String(subcategoryId || "").trim())
                .filter(Boolean)
        )];

        const existing = merged.get(categoryId) || new Set();
        normalizedSubcategoryIds.forEach((subcategoryId) => existing.add(subcategoryId));
        merged.set(categoryId, existing);
    });

    return [...merged.entries()]
        .map(([id, subcategorySet]) => ({
            id,
            subcategoryIds: [...subcategorySet]
        }))
        .sort((a, b) => a.id.localeCompare(b.id));
}

const BATCH_SIZE_SELECTION_VALUES = ["10", "25", "50", "100", "all"];
const BATCH_STATUS_VALUES = ["idle", "running", "completed", "failed", "interrupted"];

function sanitizeNumericIdList(rawIds) {
    if (!Array.isArray(rawIds)) {
        return [];
    }

    const seen = new Set();
    const normalized = [];

    rawIds.forEach((value) => {
        const id = String(value || "").trim();
        if (!/^\d+$/.test(id) || seen.has(id)) {
            return;
        }

        seen.add(id);
        normalized.push(id);
    });

    return normalized;
}

function sanitizeBatchSizeSelection(value) {
    const normalized = typeof value === "string" ? value.trim().toLowerCase() : "";
    return BATCH_SIZE_SELECTION_VALUES.includes(normalized)
        ? normalized
        : DEFAULT_SETTINGS.batchSizeSelection;
}

function sanitizeDownloadRootHistory(rawHistory) {
    if (!Array.isArray(rawHistory)) {
        return [];
    }

    const seen = new Set();
    const normalized = [];

    rawHistory.forEach((entry) => {
        const cleaned = cleanInputPath(String(entry || ""));
        if (!cleaned) {
            return;
        }

        const key = isWindows ? cleaned.toLowerCase() : cleaned;
        if (seen.has(key)) {
            return;
        }

        seen.add(key);
        normalized.push(cleaned);
    });

    return normalized.slice(0, 25);
}

function sanitizeBatchProgress(rawProgress) {
    const source = rawProgress && typeof rawProgress === "object" ? rawProgress : {};
    const status = typeof source.lastStatus === "string" ? source.lastStatus.trim().toLowerCase() : "";

    return {
        completedIds: sanitizeNumericIdList(source.completedIds),
        inProgress: typeof source.inProgress === "boolean" ? source.inProgress : false,
        inProgressIds: sanitizeNumericIdList(source.inProgressIds),
        startedAt: typeof source.startedAt === "string" ? source.startedAt.trim() : "",
        lastCompletedAt: typeof source.lastCompletedAt === "string" ? source.lastCompletedAt.trim() : "",
        lastStatus: BATCH_STATUS_VALUES.includes(status) ? status : DEFAULT_SETTINGS.batchProgress.lastStatus,
        lastError: typeof source.lastError === "string" ? source.lastError.trim() : "",
        lastRunDownloadRoot: typeof source.lastRunDownloadRoot === "string"
            ? cleanInputPath(source.lastRunDownloadRoot)
            : ""
    };
}

const desktopCredentials = createDesktopCredentialStore({
    legacyFile: getSettingsFilePath(),
    preferencesFile: path.join(app.getPath("userData"), "desktop-preferences.json"),
    protectedFile: path.join(app.getPath("userData"), "desktop-credentials.json"),
    safeStorage,
    sessionOnly
});

function loadPreferencesFromDisk(scope = credentialScope(desktopCredentials.getSession())) {
    try {
        const raw = desktopCredentials.getPreferences();
        return withoutSecrets(sanitizeSettings(scopePreferences(raw, DEFAULT_SETTINGS, scope)));
    } catch (_error) {
        return withoutSecrets(DEFAULT_SETTINGS);
    }
}

function loadSettingsFromDisk() {
    return { ...loadPreferencesFromDisk(), ...desktopCredentials.getSession() };
}

function saveSettingsToDisk(partialSettings, credentials = desktopCredentials.getSession()) {
    const scope = credentialScope(credentials);
    const base = loadPreferencesFromDisk(scope);
    const merged = withoutSecrets(sanitizeSettings({
        ...base,
        ...(partialSettings && typeof partialSettings === "object" ? partialSettings : {})
    }));
    desktopCredentials.savePreferences({ ...merged, catalogScope: scope });
    return merged;
}

function sessionBlockedReason() {
    return sessionBlockReason || loadPreferencesFromDisk().mmfSessionBlock;
}

function blockSession(reason) {
    sessionBlockReason = reason;
    invalidateSessionWork();
    if (activeRun) stopActiveRun();
    try {
        saveSettingsToDisk({ mmfSessionBlock: reason });
    } catch (_error) {
        // Keep this revision blocked even if the preference store is unavailable.
    }
}

function currentCredentialStatus() {
    return { ...desktopCredentials.status(), revision: sessionRevision, blockedReason: sessionBlockedReason() };
}

function invalidateSessionWork() {
    sessionRevision++;
    return sessionWork.invalidate();
}

function replaceDesktopSession(credentials, capturedAt) {
    const previousScope = credentialScope(desktopCredentials.getSession());
    const blockedReason = sessionBlockedReason();
    if (credentialScope(credentials) === previousScope && blockedReason) {
        return { ok: false, code: blockedReason, credentialStatus: currentCredentialStatus() };
    }
    saveSettingsToDisk({ sessionCapturedAt: capturedAt || new Date().toISOString() }, credentials);
    desktopCredentials.setSession(credentials);
    sessionBlockReason = "";
    invalidateSessionWork();
    return { ok: true, credentialStatus: currentCredentialStatus() };
}

function staleSession(revision) {
    return logoutInProgress || revision !== sessionRevision;
}

function bindShopProfile(profile) {
    const expected = loadPreferencesFromDisk().mmfAccountId;
    if (expected && expected !== profile.mmfId) {
        blockSession("account-mismatch");
        return false;
    }
    if (!expected) {
        saveSettingsToDisk({ mmfAccountId: profile.mmfId, mmfUsername: profile.username });
    }
    return true;
}

function getRateLimitEnv() {
    const settings = loadSettingsFromDisk();
    return {
        MMF_METADATA_DELAY_SEC: String(RATE_LIMITS.metadataDelaySec),
        MMF_STL_FILE_DELAY_SEC: String(RATE_LIMITS.stlFileDelaySec),
        MMF_IMAGE_DELAY_SEC: String(RATE_LIMITS.imageDelaySec),
        // Configurable disk reserve (GB, 5-100, default 10). Metadata file
        // sizes are advisory estimates and never acceptance criteria.
        MMF_MIN_FREE_SPACE_GB: String(settings.minFreeDiskSpaceGb),
        // Archive Mode: the pipeline pauses on low disk and the application
        // asks the user to resume; otherwise it stops for the session.
        MMF_ARCHIVE_MODE: settings.archiveMode ? "1" : "0",
        // Incremental update check: refresh mode makes Step 1 write
        // _metadata/model_<id>.fresh.json side files without clobbering the
        // archived metadata; Step 2 compares, updates and only then commits.
        MMF_CHECK_UPDATES: settings.checkModelUpdates ? "1" : "0",
        MMF_METADATA_REFRESH: settings.checkModelUpdates ? "1" : "0"
    };
}

function authorizeShopResponse(response) {
    const result = classifyAccountCheck(response);
    if (result.expired) blockSession(result.reason);
    if (result.valid && !bindShopProfile(extractMmfCustomerProfile(response.json))) {
        return sessionResult("account-mismatch", "The verified account changed. Capture a fresh session.");
    }
    return result;
}

async function validateStoredMmfSession(signal, purpose) {
    const revision = sessionRevision;
    if (logoutInProgress) return sessionResult("stale", "Local session clearing is in progress.");
    const blockedReason = sessionBlockedReason();
    if (blockedReason) return sessionResult(blockedReason, "Capture a fresh session.", { expired: blockedReason === "token-expired" });
    const saved = loadSettingsFromDisk();
    const cookie = scopedCookieHeader(saved.cookie);
    const medusaJwt = normalizeMedusaJwt(saved.medusaJwt);
    const medusaPublishableKey = normalizePublishableKey(saved.medusaPublishableKey);

    if (!cookie) {
        return sessionResult("missing", "No usable MMF session. Sign in and capture a session.");
    }
    if (purpose === "download") {
        return sessionResult("download-captured", "Download cookies captured. You can start with a manual model ID.",
            { downloadReady: true, cookieVerified: false });
    }
    if (!medusaJwt || !medusaPublishableKey) {
        return sessionResult("partial", "Catalog access needs a JWT and publishable key. You can download using a manual model ID.",
            { partial: true, downloadReady: true, cookieVerified: false });
    }

    try {
        const response = await requestMmfJson((url, options) => requestJson(url, options, signal), "customer-profile", CUSTOMER_PROFILE_URL, {
            headers: {
                "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:142.0) Gecko/20100101 Firefox/142.0",
                Accept: "application/json",
                Authorization: `Bearer ${medusaJwt}`,
                "x-publishable-api-key": medusaPublishableKey
            },
            timeoutMs: 15000
        });
        if (staleSession(revision)) {
            return sessionResult("stale", "The session changed during verification.");
        }
        return { ...authorizeShopResponse(response), sessionCapturedAt: saved.sessionCapturedAt };
    } catch (_error) {
        return staleSession(revision) ? sessionResult("stale", "The session changed during verification.")
            : sessionResult("unknown", "The account check could not be completed.");
    }
}

function toBashScriptPath(scriptPath) {
    if (!isWindows || typeof scriptPath !== "string") {
        return scriptPath;
    }

    return scriptPath.replace(/\\/g, "/");
}

function checkSimpleCommand(command, versionArgs) {
    const commandPath = whereCommand(command);
    if (!commandPath) {
        return {
            installed: false,
            version: "",
            path: ""
        };
    }

    const versionResult = runCommand(commandPath, versionArgs);

    return {
        installed: versionResult.ok,
        version: firstLine(versionResult.stdout),
        path: commandPath
    };
}

function appendPathEntry(currentPath, entryToAdd) {
    if (!entryToAdd) {
        return currentPath || "";
    }

    const entries = (currentPath || "")
        .split(path.delimiter)
        .map((entry) => entry.trim())
        .filter((entry) => Boolean(entry));

    const exists = entries.some((entry) => {
        if (isWindows) {
            return entry.toLowerCase() === entryToAdd.toLowerCase();
        }

        return entry === entryToAdd;
    });

    if (exists) {
        return entries.join(path.delimiter);
    }

    return [...entries, entryToAdd].join(path.delimiter);
}

function prependPathEntry(currentPath, entryToAdd) {
    if (!entryToAdd) {
        return currentPath || "";
    }

    const withoutEntry = (currentPath || "")
        .split(path.delimiter)
        .map((entry) => entry.trim())
        .filter((entry) => {
            if (!entry) {
                return false;
            }
            if (isWindows) {
                return entry.toLowerCase() !== entryToAdd.toLowerCase();
            }
            return entry !== entryToAdd;
        });

    return [entryToAdd, ...withoutEntry].join(path.delimiter);
}

function getGitUsrBinPath() {
    if (!isWindows) {
        return "";
    }

    const bashInfo = checkBash();
    if (!bashInfo.path) {
        return "";
    }

    const bashDir = path.dirname(bashInfo.path);
    const usrBin = path.join(path.dirname(bashDir), "usr", "bin");
    if (!fs.existsSync(usrBin)) {
        return "";
    }

    return usrBin;
}

function getBundledZipToolsDir() {
    if (!isWindows) {
        return "";
    }

    const toolsDir = path.join(getScriptRoot(), "tools");
    const zipExe = path.join(toolsDir, "zip.exe");
    if (!fs.existsSync(zipExe)) {
        return "";
    }

    return toolsDir;
}

function findFileRecursive(rootDir, fileName, depthRemaining = 4) {
    if (!rootDir || depthRemaining < 0 || !fs.existsSync(rootDir)) {
        return "";
    }

    let entries = [];
    try {
        entries = fs.readdirSync(rootDir, { withFileTypes: true });
    } catch (_error) {
        return "";
    }

    for (const entry of entries) {
        if (!entry.isFile()) {
            continue;
        }

        if (entry.name.toLowerCase() === fileName.toLowerCase()) {
            return path.join(rootDir, entry.name);
        }
    }

    if (depthRemaining === 0) {
        return "";
    }

    for (const entry of entries) {
        if (!entry.isDirectory()) {
            continue;
        }

        const nested = findFileRecursive(path.join(rootDir, entry.name), fileName, depthRemaining - 1);
        if (nested) {
            return nested;
        }
    }

    return "";
}

function findWindowsWingetPackageBinary(packagePrefix, binaryName) {
    if (!isWindows) {
        return "";
    }

    const localAppData = process.env.LOCALAPPDATA || path.join(app.getPath("home"), "AppData", "Local");
    const linksPath = path.join(localAppData, "Microsoft", "WinGet", "Links", binaryName);
    if (fs.existsSync(linksPath)) {
        return linksPath;
    }

    const packagesRoot = path.join(localAppData, "Microsoft", "WinGet", "Packages");
    if (!fs.existsSync(packagesRoot)) {
        return "";
    }

    try {
        const packageDirs = fs.readdirSync(packagesRoot, { withFileTypes: true })
            .filter((entry) => entry.isDirectory() && entry.name.toLowerCase().startsWith(packagePrefix.toLowerCase()))
            .map((entry) => path.join(packagesRoot, entry.name));

        for (const packageDir of packageDirs) {
            const match = findFileRecursive(packageDir, binaryName, 4);
            if (match) {
                return match;
            }
        }
    } catch (_error) {
        return "";
    }

    return "";
}

function checkJq() {
    const jqFromPath = checkSimpleCommand("jq", ["--version"]);
    if (jqFromPath.installed) {
        return {
            ...jqFromPath,
            pathInjected: false,
            detection: "path"
        };
    }

    if (!isWindows) {
        return {
            installed: false,
            version: "",
            path: "",
            pathInjected: false,
            detection: "missing"
        };
    }

    const jqFallbackPath = findWindowsWingetPackageBinary("jqlang.jq", "jq.exe");
    if (!jqFallbackPath) {
        return {
            installed: false,
            version: "",
            path: "",
            pathInjected: false,
            detection: "missing"
        };
    }

    const versionResult = runCommand(jqFallbackPath, ["--version"]);
    return {
        installed: versionResult.ok,
        version: firstLine(versionResult.stdout),
        path: jqFallbackPath,
        pathInjected: true,
        detection: "winget-package"
    };
}

function buildProcessPathWithResolvedJq() {
    let result = process.env.PATH || "";
    const bundledZipTools = getBundledZipToolsDir();
    const gitUsrBin = getGitUsrBinPath();

    if (bundledZipTools) {
        result = prependPathEntry(result, bundledZipTools);
    }
    if (gitUsrBin) {
        result = prependPathEntry(result, gitUsrBin);
    }

    const jqInfo = checkJq();
    if (jqInfo.installed && jqInfo.path) {
        result = appendPathEntry(result, path.dirname(jqInfo.path));
    }

    return result;
}

function checkPowerShell() {
    const commandName = isWindows ? "powershell" : "pwsh";
    const commandPath = whereCommand(commandName);
    if (!commandPath) {
        return {
            installed: false,
            version: "",
            path: "",
            commandName
        };
    }

    const versionArgs = ["-NoProfile", "-Command", "$PSVersionTable.PSVersion.ToString()"];
    const versionResult = runCommand(commandPath, versionArgs);

    return {
        installed: versionResult.ok,
        version: firstLine(versionResult.stdout),
        path: commandPath,
        commandName
    };
}

function checkZipPackaging(bash = checkBash()) {
    const note = "Full Step 2 requires executable zip and unzip tools.";
    if (!bash.installed) return { installed: false, version: "", path: "", note };
    const archiveTools = toBashScriptPath(path.join(getScriptRoot(), "mmf-archive-tools.sh"));
    const result = runCommand(bash.path, ["-c",
        'source "$1" || exit 1; SCRIPT_DIR="${1%/*}"; resolve_step2_archive_tools',
        "archive-preflight", archiveTools
    ], 20000, { PATH: buildProcessPathWithResolvedJq() });
    const [zip, unzip] = result.stdout.split(/\r?\n/);
    if (!result.ok || !zip || !unzip) return { installed: false, version: "", path: "", note };
    return { installed: true, version: "", path: zip, note: `Unzip: ${unzip}` };
}

function getDependencySummary() {
    if (isMac) {
        // Use portable unzip discovery for consistency with Linux/Windows paths.
        const scriptRoot = getScriptRoot();
        const unzipPath = resolveUnzip(scriptRoot);
        const installed = Boolean(unzipPath);
        return {
            isWindows: false,
            isMac: true,
            canInstall: false,
            installMethod: "manual",
            missingRequired: installed ? [] : ["unzip"],
            dependencies: [{ key: "unzip", displayName: "macOS UnZip", required: true,
                installed, version: "", path: installed ? unzipPath : "", packageId: "",
                note: "Used to verify original ZIP archives without extracting them." }]
        };
    }
    const bash = checkBash();
    const jq = checkJq();
    const zipPackaging = checkZipPackaging(bash);
    const powerShell = checkPowerShell();
    const winget = isWindows ? checkSimpleCommand("winget", ["--version"]) : { installed: false, version: "", path: "" };
    const brew = isMac ? checkSimpleCommand("brew", ["--version"]) : { installed: false, version: "", path: "" };

    const installMethod = isWindows ? "winget" : isMac ? "brew" : "manual";
    const canInstall = isWindows ? winget.installed : isMac ? brew.installed : false;

    const dependencies = [
        {
            key: "bash",
            displayName: isWindows ? "Bash (Git Bash)" : "Bash",
            required: true,
            installed: bash.installed,
            version: bash.version,
            path: bash.path,
            packageId: isWindows ? "Git.Git" : "bash"
        },
        {
            key: "jq",
            displayName: "jq",
            required: true,
            installed: jq.installed,
            version: jq.version,
            path: jq.path,
            packageId: isWindows ? "jqlang.jq" : "jq",
            note: jq.pathInjected
                ? "Detected from WinGet package path and available for app runs."
                : ""
        },
        {
            key: "zip",
            displayName: isWindows ? "zip (Step 2 packaging)" : "zip",
            required: false,
            installed: zipPackaging.installed,
            version: zipPackaging.version,
            path: zipPackaging.path,
            packageId: "",
            note: zipPackaging.note
        },
        {
            key: "powershell",
            displayName: isWindows ? "Windows PowerShell" : "PowerShell (pwsh)",
            required: false,
            installed: powerShell.installed,
            version: powerShell.version,
            path: powerShell.path,
            packageId: isWindows ? "Microsoft.PowerShell" : "powershell"
        },
        ...(isWindows
            ? [{
                key: "winget",
                displayName: "winget",
                required: false,
                installed: winget.installed,
                version: winget.version,
                path: winget.path,
                packageId: ""
            }]
            : []),
        ...(isMac
            ? [{
                key: "brew",
                displayName: "Homebrew",
                required: false,
                installed: brew.installed,
                version: brew.version,
                path: brew.path,
                packageId: ""
            }]
            : [])
    ];

    const missingRequired = dependencies
        .filter((dep) => dep.required && !dep.installed)
        .map((dep) => dep.key);

    return {
        isWindows,
        isMac,
        canInstall,
        installMethod,
        dependencies,
        missingRequired
    };
}

function installDependencyViaWinget(packageId, wingetExecutable = "winget") {
    return runCommand(
        wingetExecutable,
        [
            "install",
            "--id",
            packageId,
            "-e",
            "--accept-source-agreements",
            "--accept-package-agreements"
        ],
        15 * 60 * 1000
    );
}

function installDependencyViaBrew(packageName, brewExecutable = "brew") {
    return runCommand(
        brewExecutable,
        ["install", packageName],
        15 * 60 * 1000
    );
}

function installMissingDependencies() {
    const summaryBefore = getDependencySummary();

    if (!summaryBefore.canInstall) {
        const installerHint = summaryBefore.installMethod === "winget"
            ? "winget is not installed. Install App Installer from Microsoft Store, then retry."
            : summaryBefore.installMethod === "brew"
                ? "Homebrew is not installed. Install brew from https://brew.sh and retry."
                : "Automatic dependency install is not supported on this platform.";

        return {
            success: false,
            log: installerHint,
            summary: summaryBefore
        };
    }

    const missingInstallable = summaryBefore.dependencies.filter(
        (dep) => dep.required && !dep.installed && dep.packageId
    );

    if (missingInstallable.length === 0) {
        return {
            success: true,
            log: "No missing required dependencies.",
            summary: summaryBefore
        };
    }

    const logLines = [];
    let allSucceeded = true;
    const installerName = summaryBefore.installMethod;
    const installerDependency = summaryBefore.dependencies.find((dep) => dep.key === installerName);
    const installerExecutable = installerDependency && installerDependency.path
        ? installerDependency.path
        : installerName;

    for (const dep of missingInstallable) {
        logLines.push(`Installing ${dep.displayName} using ${installerName} package ${dep.packageId}...`);
        const result = installerName === "winget"
            ? installDependencyViaWinget(dep.packageId, installerExecutable)
            : installDependencyViaBrew(dep.packageId, installerExecutable);

        if (result.ok) {
            logLines.push(`SUCCESS: ${dep.displayName}`);
        } else {
            allSucceeded = false;
            logLines.push(`FAILED: ${dep.displayName}`);
            if (result.stderr) {
                logLines.push(result.stderr);
            }
            if (result.stdout) {
                logLines.push(result.stdout);
            }
            if (result.error) {
                logLines.push(result.error);
            }
        }

        logLines.push("");
    }

    const summaryAfter = getDependencySummary();
    if (summaryAfter.missingRequired.length > 0) {
        allSucceeded = false;
        logLines.push(`Still missing required dependencies: ${summaryAfter.missingRequired.join(", ")}`);
        logLines.push("Close and reopen the app after install if PATH updates are pending.");
    }

    return {
        success: allSucceeded,
        log: logLines.join("\n").trim(),
        summary: summaryAfter
    };
}

function getDefaultDownloadsPath() {
    try {
        const downloadsPath = app.getPath("downloads");
        if (downloadsPath && downloadsPath.trim()) {
            return downloadsPath;
        }
    } catch (_error) {
        // Ignore and use fallback below.
    }

    return path.join(app.getPath("home"), "Downloads");
}

function getWorkflowModelIdsPath() {
    const dataRoot = fs.realpathSync(app.getPath("userData"));
    const work = path.join(dataRoot, "workflow-temp");
    fs.mkdirSync(work, { recursive: true, mode: 0o700 });
    if (!fs.lstatSync(work).isDirectory() || fs.realpathSync(work) !== work) {
        throw new Error("Untrusted app workspace.");
    }
    return path.join(work, "model_ids.txt");
}

function ensureWorkflowPermissions(stepKey, rawConfig) {
    const runtime = resolveWorkflowPaths(rawConfig);
    // The configured workspace is established here (and at startup / check):
    // manual entry and picker selection are equivalent — validation is what
    // matters, not a picker ritual.
    const workspace = validateAndConfigureWorkspace(runtime.downloadsPath);
    if (!workspace.ok) {
        return { ok: false, message: workspace.message };
    }
    const config = rawConfig && typeof rawConfig === "object" ? rawConfig : {};
    const saved = loadPreferencesFromDisk();
    const stlPath = runtime.stlFilesPath;

    if (isMac) {
        if (stepKey !== "originals") return { ok: false, message: "Use Start download for macOS originals backup." };
        try {
            const { path: root } = folderGrants.requirePath(runtime.downloadsPath);
            fs.accessSync(root, fs.constants.W_OK);
            const { dev, ino } = fs.statSync(root);
            folderGrants.requirePath(root);
            return { ok: true, root, rootIdentity: { dev, ino } };
        } catch (_error) {
            return { ok: false, message: "Use the native folder picker to choose a writable backup folder." };
        }
    }

    if (stepKey === "step2-full") {
        const archiveTools = checkZipPackaging();
        if (!archiveTools.installed) return { ok: false, message: archiveTools.note };
    }

    // Recursive extraction still needs the archive-safety work before use.
    if (stepKey === "step3") {
        return { ok: false, message: "Archive extraction is disabled pending filesystem-safety review." };
    }
    const write = [];
    const read = [];
    if (stepKey === "step1") {
        write.push(runtime.downloadsPath);
    } else if (stepKey === "step2-test" || stepKey === "step2-full") {
        read.push(runtime.downloadsPath);
        write.push(stlPath);
    } else if (stepKey === "step4") {
        read.push(cleanInputPath(config.jsonPath || saved.jsonPath) || runtime.downloadsPath);
        write.push(cleanInputPath(config.foldersPath || saved.foldersPath) || stlPath);
    } else {
        return { ok: false, message: "Unknown workflow step." };
    }

    try {
        for (const target of read) {
            folderGrants.requirePath(target);
            folderGrants.inspectTree(target, false);
        }
        const targets = write.map((target) => {
            const result = folderGrants.requirePath(target, { missing: true });
            folderGrants.inspectTree(target, stepKey !== "step1");
            return result.path;
        });
        for (const target of targets) {
            fs.mkdirSync(target, { recursive: true, mode: 0o700 });
            fs.accessSync(folderGrants.requirePath(target).path, fs.constants.W_OK);
        }
        return { ok: true };
    } catch (error) {
        return {
            ok: false,
            message: `The workspace could not be used: ${String(error && error.message ? error.message : error)}`
        };
    }
}

function checkWorkspaceAuthorization(rawPath) {
    return validateAndConfigureWorkspace(rawPath);
}

// Persists the creator of every catalog model into the archive workspace's
// _metadata/creator_index.json. The bash layout layer uses this as a fallback
// when a model's own object metadata carries no creator field — it is data
// from the user's authenticated library, never a GUI-selection substitute,
// so entire-library downloads resolve creators exactly like filtered ones.
function recordCreatorIndex(items, saved) {
    try {
        const workspace = resolveWorkflowPaths({ downloadRoot: saved.downloadRoot }).downloadsPath;
        const metadataDir = layout.metadataPath(workspace);
        fs.mkdirSync(metadataDir, { recursive: true, mode: 0o700 });
        const indexFile = path.join(metadataDir, "creator_index.json");
        let index = { version: 1, updated: "", models: {} };
        try {
            const existing = JSON.parse(fs.readFileSync(indexFile, "utf8"));
            if (existing && typeof existing === "object" && existing.models && typeof existing.models === "object") {
                index = existing;
            }
        } catch (_error) {
            // no valid previous index; start fresh
        }
        let added = 0;
        for (const item of Array.isArray(items) ? items : []) {
            if (!item || !/^\d+$/.test(String(item.id))) continue;
            const name = String(item.creatorName || item.creatorUsername || "").trim();
            const id = String(item.creatorId || "").trim();
            if (!name && !id) continue;
            const entry = { name, id, username: String(item.creatorUsername || "").trim() };
            if (JSON.stringify(index.models[item.id]) !== JSON.stringify(entry)) added += 1;
            index.models[item.id] = entry;
        }
        index.updated = new Date().toISOString();
        fs.writeFileSync(indexFile, JSON.stringify(index, null, 2), { mode: 0o600 });
        return { ok: true, added };
    } catch (_error) {
        // The index is a fallback convenience; never fail the catalog run.
        return { ok: false };
    }
}

function resolveWorkflowPaths(rawConfig) {
    const scriptRoot = getScriptRoot();
    const config = rawConfig && typeof rawConfig === "object" ? rawConfig : {};
    const saved = loadSettingsFromDisk();

    const requestedDownloadRoot = config.downloadRoot !== undefined
        ? config.downloadRoot
        : saved.downloadRoot;

    const customDownloadRoot = cleanInputPath(typeof requestedDownloadRoot === "string" ? requestedDownloadRoot : "");
    const downloadsPath = customDownloadRoot || getDefaultDownloadsPath();
    const stlFilesPath = path.join(downloadsPath, "stl_files");

    return {
        scriptRoot,
        downloadsPath,
        stlFilesPath,
        modelsPath: layout.modelsPath(downloadsPath),
        metadataPath: layout.metadataPath(downloadsPath),
        customDownloadRoot
    };
}

function getRuntimeInfo(rawConfig) {
    const resolved = resolveWorkflowPaths(rawConfig);

    return {
        scriptRoot: resolved.scriptRoot,
        downloadsPath: resolved.downloadsPath,
        stlFilesPath: resolved.stlFilesPath,
        modelsPath: resolved.modelsPath,
        metadataPath: resolved.metadataPath,
        originalsPath: isMac ? path.join(resolved.downloadsPath, ORIGINALS_DIRECTORY) : "",
        downloadRoot: resolved.customDownloadRoot,
        usingDefaultDownloadRoot: !resolved.customDownloadRoot,
        isPackaged: app.isPackaged,
        platform: process.platform,
        appVersion: app.getVersion()
    };
}

// Auto-batching gives each batch its own folder, as a SIBLING of the creator
// folder -- "CreatorFour_2", not "CreatorFour\2".
//
// That is not cosmetic. The uploader reads every top-level folder inside a
// creator folder as a model, so a nested batch folder full of raw model_*.json
// dumps is reported as a failed model and breaks the upload of its parent. A
// sibling is a self-contained creator-shaped folder that uploads on its own.
//
// The next number comes from what is on disk, so a second session continues
// the series instead of writing over the first batch.
function getNextBatchFolder(rawPayload) {
    const payload = rawPayload && typeof rawPayload === "object" ? rawPayload : {};
    const raw = typeof payload.basePath === "string" ? payload.basePath.trim() : "";

    if (!raw) {
        return { ok: false, message: "No base folder given." };
    }

    // Strip a trailing _<n> so pointing at "CreatorFour_3" continues the
    // CreatorFour series rather than starting a "CreatorFour_3_1" one.
    const cleaned = raw.replace(/[\\/]+$/, "");
    const parent = path.dirname(cleaned);
    const stem = path.basename(cleaned).replace(/_\d+$/, "");

    if (!stem) {
        return { ok: false, message: `Could not work out a batch name from ${raw}` };
    }

    if (!folderGrants.allow(cleaned, { missing: true }) || !folderGrants.allow(parent)) {
        return { ok: false, message: "Authorize the parent workspace folder before using sibling batches." };
    }

    let existing = [];
    try {
        if (fs.existsSync(parent)) {
            const pattern = new RegExp("^" + stem.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "_(\\d+)$");
            existing = fs
                .readdirSync(parent, { withFileTypes: true })
                .filter((entry) => entry.isDirectory())
                .map((entry) => {
                    const m = pattern.exec(entry.name);
                    return m ? parseInt(m[1], 10) : null;
                })
                .filter((n) => Number.isFinite(n))
                .sort((a, b) => a - b);
        }
    } catch (err) {
        return { ok: false, message: `Could not read ${parent}: ${String(err && err.message ? err.message : err)}` };
    }

    const next = existing.length > 0 ? existing[existing.length - 1] + 1 : 1;

    return {
        ok: true,
        basePath: parent,
        stem,
        existing,
        nextNumber: next,
        nextPath: path.join(parent, `${stem}_${next}`)
    };
}

// Which models are already on disk, so a creator who adds a few models a week
// does not mean re-downloading everything they have ever published.
//
// The folders are the record, deliberately. A ledger file can drift from
// reality -- deleted, moved, or written when a run died half way -- whereas a
// model folder holding an archive is proof the download finished. This scans
// the creator folder and its <Creator>_<n> batch siblings.
//
// A folder with no archive in it is NOT counted: a half-finished model must be
// downloaded again, not skipped forever.
// Folders are proof a download finished, but they do not last: a large
// catalogue is uploaded and cleared as it goes, and deleting the folders would
// otherwise erase the record and re-download everything next time the creator
// adds models. So a small ledger is kept beside the creator folders, outside
// any of them, and the two sources are merged.
async function openPathInShell(payload) {
    const target = folderGrants.allow(cleanInputPath(payload?.path));
    if (!target) {
        return { ok: false, message: "Select an authorized existing directory before opening it." };
    }
    const error = await shell.openPath(target.path);
    return error ? { ok: false, message: "The selected directory could not be opened." }
        : { ok: true, path: target.path };
}

function listModelJsonFiles(rawConfig) {
    const runtime = getRuntimeInfo(rawConfig);
    const downloadsPath = runtime.downloadsPath;

    if (!folderGrants.allow(downloadsPath)) {
        return {
            downloadsPath,
            files: []
        };
    }

    const entries = fs.readdirSync(downloadsPath, { withFileTypes: true })
        .filter((entry) => entry.isFile() && /^model_\d+\.json$/i.test(entry.name)
            && folderGrants.allow(path.join(downloadsPath, entry.name), { kind: "file" }))
        .sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }))
        .map((entry) => {
            const fullPath = path.join(downloadsPath, entry.name);
            const stat = fs.statSync(fullPath);
            return {
                name: entry.name,
                id: entry.name.replace(/^model_(\d+)\.json$/i, "$1"),
                path: fullPath,
                size: stat.size,
                modifiedAt: stat.mtime.toISOString()
            };
        });

    return {
        downloadsPath,
        files: entries
    };
}

function readModelJsonFile(payload) {
    const options = payload && typeof payload === "object" ? payload : {};
    const fileName = options.fileName;
    if (typeof fileName !== "string" || !/^model_\d+\.json$/i.test(fileName)) {
        return { ok: false, message: "Invalid model JSON filename." };
    }

    const runtime = getRuntimeInfo(options);
    const filePath = path.join(runtime.downloadsPath, fileName);
    let rawText;
    try {
        rawText = folderGrants.readText(filePath, MODEL_JSON_MAX_BYTES);
    } catch (_error) {
        return { ok: false, message: "The model JSON is unavailable, unapproved or above the read limit." };
    }
    try {
        const parsed = JSON.parse(rawText);
        return {
            ok: true,
            fileName,
            filePath,
            downloadsPath: runtime.downloadsPath,
            validJson: true,
            prettyJson: JSON.stringify(scrubMetadata(parsed, desktopCredentials.getSession()), null, 2)
        };
    } catch (_error) {
        return {
            ok: true,
            fileName,
            filePath,
            downloadsPath: runtime.downloadsPath,
            validJson: false,
            prettyJson: "The file does not contain valid JSON."
        };
    }
}

function sanitizeCategoryTaxonomy(rawItems) {
    if (!Array.isArray(rawItems)) {
        return [];
    }

    const seen = new Set();
    const items = [];

    rawItems.forEach((entry) => {
        if (!entry || typeof entry !== "object") {
            return;
        }

        const id = String(entry.id || "").trim();
        if (!id || seen.has(id)) {
            return;
        }

        seen.add(id);
        items.push({
            id,
            name: typeof entry.name === "string" ? entry.name.trim() : "",
            slug: typeof entry.slug === "string" ? entry.slug.trim() : "",
            description: typeof entry.description === "string" ? entry.description.trim() : "",
            icon_url: entry.icon_url === null
                ? null
                : typeof entry.icon_url === "string" && entry.icon_url.trim()
                    ? entry.icon_url.trim()
                    : null,
            is_active: entry.is_active !== false,
            created_at: typeof entry.created_at === "string" ? entry.created_at.trim() : "",
            parent_id: entry.parent_id === null || entry.parent_id === undefined
                ? null
                : String(entry.parent_id).trim() || null
        });
    });

    return items;
}

function getCategoryTaxonomyPathCandidates() {
    return [
        path.join(__dirname, "..", CATEGORY_TAXONOMY_RELATIVE_PATH),
        path.join(getScriptRoot(), CATEGORY_TAXONOMY_RELATIVE_PATH)
    ];
}

function loadCategoryTaxonomy() {
    const candidates = [...new Set(getCategoryTaxonomyPathCandidates())];

    for (const candidatePath of candidates) {
        if (!fs.existsSync(candidatePath)) {
            continue;
        }

        try {
            const rawText = fs.readFileSync(candidatePath, "utf8");
            const parsed = JSON.parse(rawText);
            const items = sanitizeCategoryTaxonomy(parsed);

            if (items.length === 0) {
                return {
                    ok: false,
                    message: `Category taxonomy file is empty or invalid: ${candidatePath}`,
                    items: []
                };
            }

            return {
                ok: true,
                filePath: candidatePath,
                items
            };
        } catch (error) {
            return {
                ok: false,
                message: `Failed to read category taxonomy: ${String(error.message || error)}`,
                items: []
            };
        }
    }

    return {
        ok: false,
        message: `Category taxonomy file not found (${CATEGORY_TAXONOMY_FILE_NAME}).`,
        items: []
    };
}

function buildCategorySelectionTagNames(rawCategorySelection) {
    const categorySelection = sanitizeCategorySelection(rawCategorySelection);
    if (categorySelection.length === 0) {
        return {
            tagNames: [],
            taxonomyAvailable: true,
            usedFallbackIds: false,
            taxonomyMessage: ""
        };
    }

    const taxonomy = loadCategoryTaxonomy();
    const itemById = new Map();

    if (taxonomy.ok && Array.isArray(taxonomy.items)) {
        taxonomy.items.forEach((item) => {
            if (!item || typeof item !== "object") {
                return;
            }

            const itemId = String(item.id || "").trim();
            if (!itemId) {
                return;
            }

            itemById.set(itemId, item);
        });
    }

    const tagNames = [];
    const seen = new Set();
    let usedFallbackIds = false;

    const addTagName = (value) => {
        const normalized = String(value || "").trim();
        if (!normalized || seen.has(normalized)) {
            return;
        }

        seen.add(normalized);
        tagNames.push(normalized);
    };

    const resolveName = (id) => {
        const item = itemById.get(id);
        const name = item && typeof item.name === "string" ? item.name.trim() : "";

        if (name) {
            return name;
        }

        usedFallbackIds = true;
        return id;
    };

    categorySelection.forEach((entry) => {
        const categoryId = String(entry.id || "").trim();
        if (!categoryId) {
            return;
        }

        addTagName(resolveName(categoryId));

        const subcategoryIds = Array.isArray(entry.subcategoryIds) ? entry.subcategoryIds : [];
        subcategoryIds.forEach((subcategoryId) => {
            const normalizedSubcategoryId = String(subcategoryId || "").trim();
            if (!normalizedSubcategoryId) {
                return;
            }

            addTagName(resolveName(normalizedSubcategoryId));
        });
    });

    return {
        tagNames,
        taxonomyAvailable: taxonomy.ok,
        usedFallbackIds,
        taxonomyMessage: taxonomy.ok ? "" : (taxonomy.message || "")
    };
}

async function pickDirectory(payload) {
    const options = payload && typeof payload === "object" ? payload : {};
    const title = "Authorize a local workspace folder";

    const requestedPath = cleanInputPath(options.defaultPath);
    const defaultPath = folderGrants.allow(requestedPath)?.path || getDefaultDownloadsPath();

    const result = await dialog.showOpenDialog(mainWindow || undefined, {
        title,
        defaultPath,
        properties: ["openDirectory", "createDirectory", "dontAddToRecent"],
        buttonLabel: "Select"
    });

    if (result.canceled || !Array.isArray(result.filePaths) || result.filePaths.length === 0) {
        return {
            canceled: true,
            path: ""
        };
    }

    try {
        const granted = folderGrants.configureWorkspace(result.filePaths[0]);
        fs.accessSync(granted, fs.constants.W_OK);
        return { canceled: false, path: granted };
    } catch (error) {
        if (error && error.code === "MMF_WORKSPACE_MISSING") {
            return { canceled: true, message: "The selected folder does not exist." };
        }
        return { canceled: true, message: "Select a dedicated, existing directory without links." };
    }
}

function cleanInputPath(value) {
    if (typeof value !== "string") {
        return "";
    }

    return value.trim().replace(/^"(.*)"$/, "$1");
}

function normalizeModelIdsText(text) {
    if (typeof text !== "string") {
        return "";
    }

    return text
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => Boolean(line))
        .join("\n");
}

function buildModelIdsFilterText(text) {
    if (typeof text !== "string") {
        return "";
    }

    return sanitizeNumericIdList(text.split(/[\s,;]+/)).join("\n");
}

function normalizeCookie(cookie) {
    if (typeof cookie !== "string") {
        return "";
    }

    return cookie.trim().replace(/^cookie\s*:\s*/i, "");
}

function normalizeMedusaJwt(jwt) {
    if (typeof jwt !== "string") {
        return "";
    }

    return jwt.trim().replace(/^bearer\s+/i, "");
}

function normalizePublishableKey(publishableKey) {
    if (typeof publishableKey !== "string") {
        return "";
    }

    return publishableKey.trim().replace(/^x-publishable-api-key\s*:\s*/i, "");
}

function parseBoolean(value, fallback = false) {
    if (typeof value === "boolean") {
        return value;
    }

    if (typeof value === "string") {
        return /^(true|1|yes)$/i.test(value.trim());
    }

    return fallback;
}

async function resolveOwnModelIds(rawConfig, signal) {
    const config = rawConfig && typeof rawConfig === "object" ? rawConfig : {};
    const revision = config.sessionRevision;
    if (staleSession(revision) || sessionBlockedReason()) {
        return { ok: false, message: "The active session changed. Retry from the current account." };
    }
    const saved = loadSettingsFromDisk();

    const cookie = scopedCookieHeader(saved.cookie);
    const medusaJwt = normalizeMedusaJwt(saved.medusaJwt);
    const medusaPublishableKey = normalizePublishableKey(
        saved.medusaPublishableKey
    );
    const creatorIdFilterSource = config.creatorIdFilter !== undefined
        ? config.creatorIdFilter
        : config.catalogCreatorIdFilter !== undefined
            ? config.catalogCreatorIdFilter
            : saved.catalogCreatorIdFilter;
    const creatorIdFilter = normalizeCreatorIdFilter(creatorIdFilterSource);
    const catalogLoadMode = normalizeCatalogLoadMode(
        config.catalogLoadMode || saved.catalogLoadMode || DEFAULT_SETTINGS.catalogLoadMode
    );

    if (!cookie) {
        return {
            ok: false,
            message: "Cookie is required. Sign in to MMF or paste PHPSESSID and cf_clearance first."
        };
    }

    if (!medusaJwt) {
        return {
            ok: false,
            message: "Medusa JWT is required. Sign in to MMF or paste medusa_auth_token first."
        };
    }

    if (!medusaPublishableKey) {
        return {
            ok: false,
            message: "x-publishable-api-key is required. Open your MMF profile once after sign-in, or paste the pk_ key."
        };
    }

    // Already-loaded catalog for this session/mode/creator? Reuse it instead
    // of re-fetching the library.
    const catalogCacheKey = catalogCache.key({
        sessionRevision: revision,
        catalogLoadMode,
        creatorIdFilter
    });
    const cachedCatalog = catalogCache.get(catalogCacheKey);
    if (cachedCatalog) {
        return { ...cachedCatalog, cached: true };
    }

    try {
        const result = await resolveOwnCatalog({
            requestJson: (url, options) => requestJson(url, options, signal),
            sleep: (ms) => waitForSessionDelay(signal, ms, setTimeout, clearTimeout),
            checkAccount: (response) => {
                signal.throwIfAborted();
                return authorizeShopResponse(response);
            },
            cookie,
            medusaJwt,
            medusaPublishableKey,
            catalogLoadMode,
            creatorIdFilter,
            rateLimits: RATE_LIMITS,
            onProgress: (payload) => {
                if (!staleSession(revision)) emitRendererEvent("catalog:progress", payload);
            }
        });

        if (staleSession(revision)) {
            return { ok: false, message: "The active session changed. Previous results were discarded." };
        }
        if (!result.ok) {
            return {
                ok: false,
                reason: result.reason,
                message: result.message || "Failed to resolve owned model IDs."
            };
        }

        saveSettingsToDisk({ mmfAccountId: result.mmfId, mmfUsername: result.username });
        const scrubbed = scrubMetadata(result, saved);
        if (scrubbed && scrubbed.ok) {
            catalogCache.set(catalogCacheKey, scrubbed);
            recordCreatorIndex(scrubbed.items, saved);
        }
        return scrubbed;
    } catch (error) {
        return {
            ok: false,
            message: "Could not complete the catalog request."
        };
    }
}

function emitRendererEvent(channel, payload) {
    if (!mainWindow || mainWindow.isDestroyed()) {
        return;
    }

    mainWindow.webContents.send(channel, payload);
}

function emitWorkflowLog(runId, stream, text) {
    emitRendererEvent("workflow:log", {
        runId,
        stream,
        text
    });
}

function emitWorkflowState(payload) {
    emitRendererEvent("workflow:state", payload);
}

function getBashExecutablePath() {
    const info = checkBash();
    return info.installed ? info.path : "";
}

function getPowerShellExecutablePath() {
    const info = checkPowerShell();
    return info.installed ? info.path : "";
}

function getPowerShellFileArgs(scriptPath) {
    return ["-NoProfile", "-File", scriptPath];
}

function ensureFileExists(filePath) {
    return fs.existsSync(filePath);
}

function startProcessRun(plan) {
    if (activeRun) {
        return {
            accepted: false,
            message: "Another workflow step is already running."
        };
    }

    const runId = `run_${Date.now()}_${++runCounter}`;
    const child = spawn(plan.command, plan.args, {
        cwd: plan.cwd,
        env: buildWorkflowEnvironment(plan.stepKey, process.env, plan.env),
        windowsHide: true,
        shell: false,
        detached: !isWindows
    });

    const runRecord = {
        runId,
        child,
        stopRequested: false,
        stopping: null,
        label: plan.label,
        commandLine: [plan.command, ...plan.args].join(" "),
        cwd: plan.cwd,
        stepKey: plan.stepKey,
        closed: new Promise((resolve) => child.once("close", resolve))
    };

    activeRun = runRecord;

    emitWorkflowState({
        type: "started",
        runId,
        label: runRecord.label,
        commandLine: runRecord.commandLine,
        cwd: runRecord.cwd,
        warnings: plan.warnings || []
    });

    const originals = plan.originals ? createOriginalsOutcomes(plan.originals.models, (outcome, resolved, total) => {
        emitWorkflowState({ type: "originals-progress", runId, outcome, resolved, total });
    }) : null;
    const stdout = createWorkflowLogFilter(desktopCredentials.getSession(), (text) => {
        if (!originals?.receive(text)) emitWorkflowLog(runId, "stdout", text);
    });
    const stderr = createWorkflowLogFilter(desktopCredentials.getSession(), (text) => emitWorkflowLog(runId, "stderr", text));
    child.stdout.on("data", stdout.push);
    child.stderr.on("data", stderr.push);

    child.on("error", (error) => {
        emitWorkflowState({
            type: "error",
            runId,
            message: error.code === "ENOENT" ? "The workflow executable was not found." : "The workflow executable could not be started."
        });
    });

    function finishRun(code, signal) {
        if (activeRun !== runRecord) return;
        activeRun = null;
        // Exit 5 = partial completion: required assets are missing for at
        // least one model (see the worker's summary). It must be reported as
        // an explicit partial result — never as overall success.
        const partial = code === 5;
        // Exit 91 = a credential-scope failure (missing-scoped-cookie): the
        // route was approved but the session cookies did not reach the
        // transfer worker. Reported distinctly from destination-policy
        // blocks; the batch result is partial, never a success.
        const credentialStopped = code === 91;
        // Exit 7 = the run stopped (or, in Archive Mode, paused) because free
        // disk space reached the configured reserve. Recoverable, never a
        // failure; resuming is always an explicit user decision.
        const diskStopped = code === 7;
        emitWorkflowState(runRecord.stopRequested
            ? { type: "stopped", runId, code, signal }
            : {
                type: "completed",
                runId,
                code,
                signal,
                partial,
                diskStopped,
                credentialStopped,
                ...(originals?.finish(code) || { success: code === 0 || code === 5 })
            });
    }

    child.on("close", (code, signal) => {
        stdout.end();
        stderr.end();
        runRecord.closeResult = { code, signal };
        if (!runRecord.stopRequested) finishRun(code, signal);
    });
    runRecord.finish = () => finishRun(runRecord.closeResult?.code, runRecord.closeResult?.signal);

    writeWorkflowCredential(child.stdin, plan.originals ? JSON.stringify(plan.originals) : plan.cookie);

    return {
        accepted: true,
        runId,
        label: runRecord.label,
        commandLine: runRecord.commandLine,
        cwd: runRecord.cwd,
        warnings: plan.warnings || []
    };
}

function buildStepPlan(stepKey, rawConfig, permissions) {
    const config = rawConfig && typeof rawConfig === "object" ? rawConfig : {};
    const runtime = resolveWorkflowPaths(config);
    const scriptRoot = runtime.scriptRoot;
    const downloadsPath = runtime.downloadsPath;
    const stlFilesPath = runtime.stlFilesPath;

    const saved = loadSettingsFromDisk();
    const cookie = scopedCookieHeader(saved.cookie);
    if ((stepKey === "step1" || stepKey === "step2-test" || stepKey === "step2-full") && /[\x00-\x1f\x7f]/.test(cookie)) {
        return { accepted: false, message: "The MMF cookie contains an invalid control character." };
    }
    if (stepKey === "originals") {
        const rawIds = typeof config.modelIdsText === "string" ? config.modelIdsText.trim().split(/\s+/) : [];
        const models = [...new Set(rawIds)];
        if (!cookie || !models.length || models.length > 500 || models.some((id) => !MODEL_ID.test(id))) {
            return { accepted: false, message: "Supply both MMF cookies and select 1 to 500 valid model IDs." };
        }
        const script = path.join(scriptRoot, "electron", "mmf-originals.js");
        // Resolve unzip using portable discovery (env override → bash+mmf-archive-tools.sh → PATH → known roots).
        const unzipPath = resolveUnzip(scriptRoot);
        if (!ensureFileExists(script) || !unzipPath) {
            return { accepted: false, message: "The originals worker and a working unzip executable are required." };
        }
        return {
            accepted: true,
            stepKey,
            label: "Back up originals",
            command: process.execPath,
            args: [script],
            cwd: permissions.root,
            env: { ELECTRON_RUN_AS_NODE: "1", MMF_UNZIP_PATH: unzipPath },
            originals: { root: permissions.root, rootIdentity: permissions.rootIdentity,
                models, scope: credentialScope(saved), cookie }
        };
    }
    const modelIdsText = normalizeModelIdsText(config.modelIdsText || saved.modelIdsText || "");
    const categorySelectionSource = config.categorySelection !== undefined
        ? config.categorySelection
        : saved.categorySelection;
    const categorySelection = sanitizeCategorySelection(categorySelectionSource);
    const categorySelectionJson = JSON.stringify(categorySelection);
    const categorySelectionTagNamesInfo = buildCategorySelectionTagNames(categorySelection);
    const categorySelectionTagNamesJson = JSON.stringify(categorySelectionTagNamesInfo.tagNames);
    const namingFormatSource = config.namingFormat || saved.namingFormat;
    const namingFormat = namingFormatSource === "NAME_ONLY" ? "NAME_ONLY" : "ID_NAME";
    const maxNameLengthInput = Number.parseInt(
        config.maxNameLength !== undefined ? config.maxNameLength : saved.maxNameLength,
        10
    );
    const maxNameLength = Number.isNaN(maxNameLengthInput)
        ? 80
        : Math.max(10, Math.min(160, maxNameLengthInput));
    const warnings = [];

    const bashPath = getBashExecutablePath();
    const powerShellPath = getPowerShellExecutablePath();
    const processPathWithResolvedJq = buildProcessPathWithResolvedJq();
    const jqInfo = checkJq();

    if (stepKey === "step1") {
        if (!bashPath) {
            return {
                accepted: false,
                message: isWindows ? "Bash was not found. Install Git Bash first." : "Bash was not found."
            };
        }

        if (!cookie) {
            return {
                accepted: false,
                message: "Session cookie is required for Step 1."
            };
        }

        if (!modelIdsText) {
            return {
                accepted: false,
                message: "At least one model ID is required for Step 1."
            };
        }

        if (cookie && !/(^|;\s*)PHPSESSID=/i.test(cookie)) {
            warnings.push("Cookie is missing PHPSESSID.");
        }
        if (cookie && !/(^|;\s*)cf_clearance=/i.test(cookie)) {
            warnings.push("Cookie is missing cf_clearance.");
        }
        if (isWindows && jqInfo.installed && jqInfo.pathInjected) {
            warnings.push("jq was detected in the WinGet package folder and injected into PATH for this run.");
        }

        let modelIdsPath;
        try {
            modelIdsPath = getWorkflowModelIdsPath();
            writePrivateText(modelIdsPath, `${modelIdsText}\n`);
        } catch (_error) {
            return { accepted: false, message: "The private workflow ID file could not be written." };
        }

        const scriptPath = path.join(scriptRoot, "1_mmf_download_metadata.sh");
        if (!ensureFileExists(scriptPath)) {
            return {
                accepted: false,
                message: `Script not found: ${scriptPath}`
            };
        }

        return {
            accepted: true,
            stepKey,
            label: "Step 1 - Download metadata",
            cookie,
            command: bashPath,
            args: [toBashScriptPath(scriptPath)],
            cwd: scriptRoot,
            env: {
                MMF_HTTP_ELECTRON: toBashScriptPath(process.execPath),
                MMF_DOWNLOAD_ROOT: downloadsPath,
                MMF_MODEL_IDS_PATH: modelIdsPath,
                MMF_EMIT_PROGRESS: "1",
                PATH: processPathWithResolvedJq,
                ...getRateLimitEnv()
            },
            warnings
        };
    }

    if (stepKey === "step2-test" || stepKey === "step2-full") {
        if (!bashPath) {
            return {
                accepted: false,
                message: isWindows ? "Bash was not found. Install Git Bash first." : "Bash was not found."
            };
        }

        if (!cookie) {
            return {
                accepted: false,
                message: "Session cookie is required for Step 2."
            };
        }

        if (!fs.existsSync(downloadsPath)) {
            return {
                accepted: false,
                message: `Download folder was not found: ${downloadsPath}. Run Step 1 first.`
            };
        }

        if (cookie && !/(^|;\s*)PHPSESSID=/i.test(cookie)) {
            warnings.push("Cookie is missing PHPSESSID.");
        }
        if (cookie && !/(^|;\s*)cf_clearance=/i.test(cookie)) {
            warnings.push("Cookie is missing cf_clearance.");
        }
        if (isWindows && jqInfo.installed && jqInfo.pathInjected) {
            warnings.push("jq was detected in the WinGet package folder and injected into PATH for this run.");
        }
        if (categorySelection.length > 0 && !categorySelectionTagNamesInfo.taxonomyAvailable) {
            warnings.push(categorySelectionTagNamesInfo.taxonomyMessage || "Category taxonomy was unavailable. Fallback tag names may use IDs.");
        } else if (categorySelectionTagNamesInfo.usedFallbackIds) {
            warnings.push("Some category/subcategory fallback tag values use IDs because names were not found.");
        }

        const scriptPath = path.join(scriptRoot, "mmf_download_stl_files_enhanced.sh");
        if (!ensureFileExists(scriptPath)) {
            return {
                accepted: false,
                message: `Script not found: ${scriptPath}`
            };
        }

        const args = [scriptPath];
        if (stepKey === "step2-test") {
            args.push("--test");
        }
        const modelIdsFilterText = buildModelIdsFilterText(modelIdsText);

        return {
            accepted: true,
            stepKey,
            label: stepKey === "step2-test" ? "Step 2 - Test mode" : "Step 2 - Full download",
            cookie,
            command: bashPath,
            args: args.map((value, index) => (index === 0 ? toBashScriptPath(value) : value)),
            cwd: downloadsPath,
            env: {
                MMF_HTTP_ELECTRON: toBashScriptPath(process.execPath),
                MMF_CATEGORY_SELECTION_JSON: categorySelectionJson,
                MMF_CATEGORY_SELECTION_TAG_NAMES_JSON: categorySelectionTagNamesJson,
                MMF_NAMING_FORMAT: namingFormat,
                MMF_MAX_NAME_LENGTH: String(maxNameLength),
                MMF_EMIT_PROGRESS: "1",
                ...(modelIdsFilterText ? { MMF_MODEL_IDS_FILTER: modelIdsFilterText } : {}),
                PATH: processPathWithResolvedJq,
                ...getRateLimitEnv()
            },
            warnings
        };
    }

    if (stepKey === "step3") {
        const basePath = cleanInputPath(config.basePath || saved.basePath) || resolved.modelsPath;
        const extractInPlace = parseBoolean(
            config.extractInPlace !== undefined ? config.extractInPlace : saved.extractInPlace,
            true
        );

        if (isWindows) {
            if (!powerShellPath) {
                return {
                    accepted: false,
                    message: "PowerShell was not found."
                };
            }

            const scriptPath = path.join(scriptRoot, "3_extract_all_zips.ps1");
            if (!ensureFileExists(scriptPath)) {
                return {
                    accepted: false,
                    message: `Script not found: ${scriptPath}`
                };
            }

            return {
                accepted: true,
                stepKey,
                label: "Step 3 - Extract ZIP files",
                command: powerShellPath,
                args: getPowerShellFileArgs(scriptPath),
                cwd: scriptRoot,
                env: {
                    MMF_BASE_PATH: basePath,
                    MMF_EXTRACT_IN_PLACE: extractInPlace ? "true" : "false"
                },
                warnings
            };
        }

        if (!bashPath) {
            return {
                accepted: false,
                message: "Bash was not found."
            };
        }

        const scriptPath = path.join(scriptRoot, "3_extract_all_zips.sh");
        if (!ensureFileExists(scriptPath)) {
            return {
                accepted: false,
                message: `Script not found: ${scriptPath}`
            };
        }

        return {
            accepted: true,
            stepKey,
            label: "Step 3 - Extract ZIP files",
            command: bashPath,
            args: [toBashScriptPath(scriptPath)],
            cwd: scriptRoot,
            env: {
                MMF_BASE_PATH: basePath,
                MMF_EXTRACT_IN_PLACE: extractInPlace ? "true" : "false",
                PATH: processPathWithResolvedJq
            },
            warnings
        };
    }

    if (stepKey === "step4") {
        const jsonPath = cleanInputPath(config.jsonPath || saved.jsonPath) || downloadsPath;
        const foldersPath = cleanInputPath(config.foldersPath || saved.foldersPath) || resolved.modelsPath;
        const namingFormatSource = config.namingFormat || saved.namingFormat;
        const namingFormat = namingFormatSource === "NAME_ONLY" ? "NAME_ONLY" : "ID_NAME";
        const maxNameLengthInput = Number.parseInt(
            config.maxNameLength !== undefined ? config.maxNameLength : saved.maxNameLength,
            10
        );
        const maxNameLength = Number.isNaN(maxNameLengthInput)
            ? 80
            : Math.max(10, Math.min(160, maxNameLengthInput));

        if (isWindows) {
            if (!powerShellPath) {
                return {
                    accepted: false,
                    message: "PowerShell was not found."
                };
            }

            const scriptPath = path.join(scriptRoot, "4_rename_folders_from_json.ps1");
            if (!ensureFileExists(scriptPath)) {
                return {
                    accepted: false,
                    message: `Script not found: ${scriptPath}`
                };
            }

            return {
                accepted: true,
                stepKey,
                label: "Step 4 - Rename folders from JSON",
                command: powerShellPath,
                args: getPowerShellFileArgs(scriptPath),
                cwd: scriptRoot,
                env: {
                    MMF_JSON_PATH: jsonPath,
                    MMF_FOLDERS_PATH: foldersPath,
                    MMF_NAMING_FORMAT: namingFormat,
                    MMF_MAX_NAME_LENGTH: String(maxNameLength)
                },
                warnings
            };
        }

        if (!bashPath) {
            return {
                accepted: false,
                message: "Bash was not found."
            };
        }

        const scriptPath = path.join(scriptRoot, "4_rename_folders_from_json.sh");
        if (!ensureFileExists(scriptPath)) {
            return {
                accepted: false,
                message: `Script not found: ${scriptPath}`
            };
        }

        return {
            accepted: true,
            stepKey,
            label: "Step 4 - Rename folders from JSON",
            command: bashPath,
            args: [toBashScriptPath(scriptPath)],
            cwd: scriptRoot,
            env: {
                MMF_JSON_PATH: jsonPath,
                MMF_FOLDERS_PATH: foldersPath,
                MMF_NAMING_FORMAT: namingFormat,
                MMF_MAX_NAME_LENGTH: String(maxNameLength),
                PATH: processPathWithResolvedJq
            },
            warnings
        };
    }

    return {
        accepted: false,
        message: "Unknown workflow step."
    };
}

function stopActiveRun() {
    const run = activeRun;
    if (!run?.child.pid) {
        return { stopped: false, message: "No workflow process is running." };
    }
    const { runId, child } = run;
    if (!run.stopping) {
        run.stopRequested = true;
        emitWorkflowState({ type: "stop-requested", runId });
        run.stopping = Promise.resolve().then(async () => {
            try {
                const signaled = isWindows
                    ? runCommand("taskkill", ["/PID", String(child.pid), "/T", "/F"], 10000).ok
                    : await stopProcessGroup(child.pid);
                if (signaled && await waitForProcessClose(run.closed)) {
                    run.finish();
                    return true;
                }
            } catch (_error) {
                // Keep the run tracked until its termination can be confirmed.
            }
            run.stopping = null;
            emitWorkflowState({ type: "error", runId, message: "Workflow termination could not be confirmed." });
            return false;
        });
    }
    return { stopped: true, runId, completed: run.stopping };
}

const desktopPage = path.join(__dirname, "..", "gui", "index.html");
const handleDesktopIpc = createDesktopIpcRegistrar(ipcMain, () => mainWindow, pathToFileURL(desktopPage).href);

function createMainWindow() {
    mainWindow = new BrowserWindow({
        width: 1320,
        height: 900,
        minWidth: 1080,
        minHeight: 760,
        show: false,
        title: "Bulk Downloader",
        icon: getIconPath(),
        webPreferences: {
            preload: path.join(__dirname, "preload.js"),
            contextIsolation: true,
            nodeIntegration: false,
            sandbox: true
        }
    });

    mainWindow.once("ready-to-show", () => {
        mainWindow.show();
    });

    mainWindow.on("closed", () => {
        mainWindow = null;
    });

    protectDesktopNavigation(mainWindow.webContents);
    if (startupSmoke) {
        mainWindow.webContents.on("did-finish-load", () => {
            startupSmokeReport.ready = true;
            writeStartupSmokeReport();
            setTimeout(() => app.exit(0), 250);
        });
        mainWindow.webContents.on("did-fail-load", (_event, code, description) => {
            startupSmokeReport.rendererError = `did-fail-load ${code} ${description}`;
            writeStartupSmokeReport();
            app.exit(1);
        });
        mainWindow.webContents.on("console-message", (_event, level, message) => {
            // Renderer console errors are recorded for visibility but are
            // not startup failures by themselves: the shipped UI logs
            // policy-level messages (e.g. CSP inline-style blocks) while
            // loading perfectly well. A startup failure is an uncaught
            // exception, an unhandled rejection, or a failed page load.
            if (level >= 3 && startupSmokeReport.consoleErrors.length < 10) {
                startupSmokeReport.consoleErrors.push(String(message).slice(0, 300));
            }
        });
    }
    mainWindow.loadFile(desktopPage);
}

handleDesktopIpc("desktop:check-dependencies", async () => {
    return getDependencySummary();
});

handleDesktopIpc("desktop:install-missing-dependencies", async () => {
    const { response } = await dialog.showMessageBox(mainWindow, {
        type: "warning",
        message: "Install missing applications with the system package manager?",
        buttons: ["Cancel", "Install"],
        defaultId: 0,
        cancelId: 0
    });
    if (response !== 1) return { success: false, log: "Dependency installation canceled." };
    return installMissingDependencies();
});

handleDesktopIpc("desktop:get-runtime-info", async (_event, payload) => {
    return getRuntimeInfo(payload);
});

handleDesktopIpc("desktop:next-batch-folder", async (_event, payload) => {
    return getNextBatchFolder(payload);
});

handleDesktopIpc("desktop:scan-downloaded-ids", async (_event, payload) => {
    if (logoutInProgress || (payload?.sessionRevision !== undefined && staleSession(payload.sessionRevision))) {
        return { ok: false, code: "stale-session" };
    }
    return downloadHistory.scanDownloadedModelIds(payload, credentialScope(desktopCredentials.getSession()));
});

handleDesktopIpc("desktop:record-downloaded-ids", async (_event, payload) => {
    if (isMac) return { ok: false, message: "macOS originals use verified publication receipts." };
    if (logoutInProgress || sessionBlockedReason() || (payload?.sessionRevision !== undefined && staleSession(payload.sessionRevision))) {
        return { ok: false, code: "stale-session" };
    }
    return downloadHistory.recordDownloadedIds(payload, credentialScope(desktopCredentials.getSession()));
});

// Explicit, user-confirmed migration of the flat archive layout into the
// hierarchical models/<Creator>/<Model>/ structure. Two phases, both driven
// from the renderer: "preview" prints the plan and changes nothing, "apply"
// executes it (resumable via the script's journal). The renderer shows the
// preview and asks for confirmation before requesting "apply".
handleDesktopIpc("desktop:migrate-archive-layout", async (_event, payload) => {
    const mode = payload && payload.mode === "apply" ? "apply" : "preview";
    if (mode === "apply" && (activeRunId || pipelineRunning)) {
        return { ok: false, message: "A download is active or paused. Stop it before migrating the archive layout." };
    }
    const bashPath = getBashExecutablePath();
    if (!bashPath) {
        return { ok: false, message: isWindows ? "Bash was not found. Install Git Bash first." : "Bash was not found." };
    }
    const scriptPath = path.join(scriptRoot, "mmf-migrate-layout.sh");
    if (!fs.existsSync(scriptPath)) {
        return { ok: false, message: "Migration script not found." };
    }
    const resolved = resolveWorkflowPaths(payload || {});
    if (!fs.existsSync(resolved.downloadsPath)) {
        return { ok: false, message: "The download workspace folder does not exist yet." };
    }
    const run = runCommand(
        bashPath,
        [toBashScriptPath(scriptPath), `--${mode}`, toBashScriptPath(resolved.downloadsPath)],
        30 * 60 * 1000,
        {}
    );
    const output = [run.stdout, run.stderr].filter(Boolean).join("\n").trim();
    if (run.status === 3) {
        return { ok: true, nothingToMigrate: true, output };
    }
    if (run.status === 4) {
        return { ok: true, conflicts: true, output };
    }
    if (run.status === 0) {
        return { ok: true, output };
    }
    return { ok: false, output, message: `Migration ${mode} failed (exit ${run.status}).${output ? " Details in the returned output." : ""}` };
});

handleDesktopIpc("desktop:pick-directory", async (_event, payload) => {
    return pickDirectory(payload);
});

handleDesktopIpc("desktop:check-workspace", async (_event, payload) => {
    return checkWorkspaceAuthorization(payload?.path);
});

handleDesktopIpc("desktop:normalize-native-path", (_event, payload) => {
    return normalizeNativePath(typeof payload?.value === "string" ? payload.value : "");
});

handleDesktopIpc("desktop:open-path", async (_event, payload) => {
    return openPathInShell(payload);
});

handleDesktopIpc("desktop:list-model-json-files", async (_event, payload) => {
    return listModelJsonFiles(payload);
});

handleDesktopIpc("desktop:read-model-json-file", async (_event, payload) => {
    return readModelJsonFile(payload);
});

handleDesktopIpc("desktop:get-category-taxonomy", async () => {
    return loadCategoryTaxonomy();
});

handleDesktopIpc("desktop:load-settings", async () => {
    return { ...scrubMetadata(loadPreferencesFromDisk(), desktopCredentials.getSession()), credentialStatus: currentCredentialStatus() };
});

handleDesktopIpc("desktop:save-settings", async (_event, payload) => {
    if (staleSession(payload?.sessionRevision)) {
        return { ok: false, code: "stale-session" };
    }
    const { mmfAccountId, mmfUsername, mmfSessionBlock, sessionCapturedAt, ...preferences } = payload;
    return scrubMetadata(saveSettingsToDisk(preferences), desktopCredentials.getSession());
});

handleDesktopIpc("desktop:import-session", async (_event, payload) => {
    if (activeRun || staleSession(payload?.sessionRevision)) {
        return { ok: false, code: "stale-session" };
    }
    const cookie = scopedCookieHeader(normalizeCookie(payload?.cookie));
    const medusaJwt = normalizeMedusaJwt(payload?.medusaJwt);
    const medusaPublishableKey = normalizePublishableKey(payload?.medusaPublishableKey);
    if (!cookie || [medusaJwt, medusaPublishableKey].some((value) => /[\x00-\x20\x7f]/.test(value))) {
        return { ok: false, code: "invalid-credentials" };
    }
    return replaceDesktopSession({ cookie, medusaJwt, medusaPublishableKey });
});

handleDesktopIpc("desktop:change-credential-storage", async (_event, action) => {
    if (sessionOnly) return { ok: false, code: "session-only", credentialStatus: currentCredentialStatus() };
    const choices = {
        migrate: {
            title: "Migrate legacy credentials?",
            detail: "Fresh sign-in is recommended. Migration uses protected OS storage and removes the old entries only after the new copy is verified.",
            button: "Migrate credentials",
            apply: desktopCredentials.migrateLegacy
        },
        remove: {
            title: "Remove legacy credentials?",
            detail: "Sign in again for a fresh session. Older copies may remain in backups, snapshots or on storage media.",
            button: "Remove legacy credentials",
            apply: desktopCredentials.removeLegacy
        },
        remember: {
            title: "Remember the current session on this device?",
            detail: "The app will use protected OS storage. You can also keep this session in memory only.",
            button: "Remember session",
            apply: desktopCredentials.remember
        }
    };
    if (typeof action !== "string" || !Object.hasOwn(choices, action)) {
        return { ok: false, code: "unsupported-action" };
    }
    const choice = choices[action];
    const revision = sessionRevision;
    const { response } = await dialog.showMessageBox(mainWindow, {
        type: "question",
        message: choice.title,
        detail: choice.detail,
        buttons: ["Cancel", choice.button],
        cancelId: 0,
        defaultId: 0
    });
    if (logoutInProgress || staleSession(revision) || (action === "migrate" && activeRun)) {
        return { ok: false, code: "stale-session", credentialStatus: currentCredentialStatus() };
    }
    // remember/migrateLegacy are async (async safeStorage availability probe);
    // await them so the result and the refreshed status are complete.
    const result = await choice.apply(response === 1);
    if (result.ok && action === "migrate") {
        sessionBlockReason = "";
        invalidateSessionWork();
    }
    return { ...result, credentialStatus: currentCredentialStatus() };
});

// Browse Creators: discover the creators represented in the user's owned
// library using the existing authenticated catalog retrieval. The index is
// cached per session generation; Refresh Creators bypasses the cache. The
// index survives creator-selection resets — clearing a selection never
// invalidates the creator index or the session.
async function browseCreators(rawConfig, signal) {
    const config = rawConfig && typeof rawConfig === "object" ? rawConfig : {};
    const revision = config.sessionRevision;
    if (staleSession(revision) || sessionBlockedReason()) {
        return { ok: false, message: "The active session changed. Retry from the current account." };
    }
    const saved = loadSettingsFromDisk();
    const cookie = scopedCookieHeader(saved.cookie);
    const medusaJwt = normalizeMedusaJwt(saved.medusaJwt);
    const medusaPublishableKey = normalizePublishableKey(saved.medusaPublishableKey);
    if (!cookie) {
        return { ok: false, message: "Cookie is required. Sign in to MMF or paste PHPSESSID and cf_clearance first." };
    }
    if (!medusaJwt) {
        return { ok: false, message: "Medusa JWT is required. Sign in to MMF or paste medusa_auth_token first." };
    }
    if (!medusaPublishableKey) {
        return { ok: false, message: "x-publishable-api-key is required. Open your MMF profile once after sign-in, or paste the pk_ key." };
    }

    const refresh = config.refresh === true;
    const cacheKey = catalogCache.key({
        sessionRevision: revision,
        catalogLoadMode: "creators",
        // Refresh bypasses the cache with a one-shot nonce key.
        creatorIdFilter: refresh ? `refresh-${Date.now()}` : ""
    });
    if (!refresh) {
        const cached = catalogCache.get(cacheKey);
        if (cached) return { ...cached, cached: true };
    }

    try {
        const result = await resolveCreatorIndex({
            requestJson: (url, options) => requestJson(url, options, signal),
            sleep: (ms) => waitForSessionDelay(signal, ms, setTimeout, clearTimeout),
            checkAccount: (response) => {
                signal.throwIfAborted();
                return authorizeShopResponse(response);
            },
            cookie,
            medusaJwt,
            medusaPublishableKey,
            rateLimits: RATE_LIMITS,
            onProgress: (payload) => {
                if (!staleSession(revision)) emitRendererEvent("catalog:progress", payload);
            }
        });
        if (staleSession(revision)) {
            return { ok: false, message: "The active session changed. Previous results were discarded." };
        }
        if (result && result.ok) {
            catalogCache.set(cacheKey, result);
        }
        return result;
    } catch (_error) {
        return { ok: false, message: "Could not load the creator index." };
    }
}

handleDesktopIpc("desktop:browse-creators", async (_event, payload) => {
    const result = await sessionWork.run((signal) => browseCreators(payload, signal));
    return result;
});

handleDesktopIpc("desktop:clear-catalog-cache", async () => {
    catalogCache.clear();
    return { ok: true };
});

handleDesktopIpc("desktop:resolve-own-model-ids", async (_event, payload) => {
    const result = await sessionWork.run((signal) => resolveOwnModelIds(payload, signal));
    return { ...result, credentialStatus: currentCredentialStatus() };
});

handleDesktopIpc("desktop:show-confirm-dialog", async (_event, payload) => {
    const message = typeof payload === "string" ? payload : (payload && payload.message) || "";
    const result = await dialog.showMessageBox(mainWindow, {
        type: "question",
        buttons: ["OK", "Cancel"],
        defaultId: 0,
        cancelId: 1,
        message
    });
    return result.response === 0;
});

handleDesktopIpc("desktop:show-alert-dialog", async (_event, payload) => {
    const message = typeof payload === "string" ? payload : (payload && payload.message) || "";
    await dialog.showMessageBox(mainWindow, {
        type: "info",
        buttons: ["OK"],
        message
    });
});

handleDesktopIpc("desktop:open-mmf-login", async () => {
    if (logoutInProgress) {
        return { ok: false, message: "Wait for local session clearing to finish." };
    }
    try {
        const saved = loadSettingsFromDisk();
        const hasSavedSession = Boolean(
            saved.cookie || saved.medusaJwt || saved.medusaPublishableKey
        );

        const revision = sessionRevision;
        return await openMmfLoginWindow({ id: saved.mmfAccountId, username: saved.mmfUsername }, {
            forceLogin: !hasSavedSession || Boolean(sessionBlockedReason()),
            expectedCookie: scopedCookieHeader(saved.cookie),
            isCurrent: () => !staleSession(revision)
        });
    } catch (error) {
        return {
            ok: false,
            message: "Could not open the MyMiniFactory sign-in window."
        };
    }
});

handleDesktopIpc("desktop:clear-mmf-browser-session", async () => {
    if (logoutInProgress) {
        return { ok: false, message: "Wait for local session clearing to finish.",
            credentialStatus: currentCredentialStatus() };
    }
    logoutInProgress = true;
    const cancelled = invalidateSessionWork();
    try {
        const workflow = activeRun ? (stopActiveRun().completed ?? false) : true;
        const local = desktopCredentials.clearSession();
        const [browser, stopped] = await Promise.all([clearMmfBrowserSession(), workflow, cancelled]);
        sessionBlockReason = "";
        const credentialStatus = currentCredentialStatus();
        return {
            ok: browser.ok && local.ok && stopped,
            workflowStopped: stopped,
            protectedSessionSuppressed: local.revoked === true,
            stores: { memory: true, protected: local.ok, browser: browser.browser, legacyBrowser: browser.legacyBrowser,
                legacy: credentialStatus.legacy },
            credentialStatus
        };
    } catch (_error) {
        return { ok: false, message: "Some local session stores could not be cleared.",
            credentialStatus: currentCredentialStatus() };
    } finally {
        logoutInProgress = false;
    }
});

handleDesktopIpc("desktop:capture-mmf-session", async () => {
    if (activeRun || logoutInProgress) {
        return { ok: false, message: "Finish the current workflow before replacing the session." };
    }
    const revision = sessionRevision;
    const captured = await captureMmfSession();
    if (activeRun || staleSession(revision)) {
        return { ok: false, message: "The active session changed during capture." };
    }
    if (captured?.ok) {
        const credentials = {
            cookie: scopedCookieHeader(captured.cookie),
            medusaJwt: normalizeMedusaJwt(captured.medusaJwt),
            medusaPublishableKey: normalizePublishableKey(captured.medusaPublishableKey)
        };
        if (!credentials.cookie || [credentials.medusaJwt, credentials.medusaPublishableKey].some((value) => /[\x00-\x20\x7f]/.test(value))) {
            return { ok: false, message: "The browser returned invalid session fields. Capture a fresh session." };
        }
        return replaceDesktopSession(credentials, captured.capturedAt);
    }
    return {
        ok: false,
        openedLoginWindow: Boolean(captured?.openedLoginWindow),
        message: captured?.message || "Session capture failed.",
        failedStage: captured?.failedStage || "unknown",
        diagnostics: captured?.diagnostics || {},
        authLog: captured?.authLog || []
    };
});

handleDesktopIpc("desktop:validate-mmf-session", async (_event, payload) => {
    if (payload?.sessionRevision !== undefined && staleSession(payload.sessionRevision)) {
        return { ...sessionResult("stale", "The session changed before verification."), credentialStatus: currentCredentialStatus() };
    }
    const result = await sessionWork.run((signal) => validateStoredMmfSession(signal, payload?.purpose));
    return { ...result, credentialStatus: currentCredentialStatus() };
});

handleDesktopIpc("desktop:close-mmf-login", async () => {
    closeMmfLoginWindow();
    return { ok: true };
});

handleDesktopIpc("desktop:start-workflow-step", async (_event, payload) => {
    const stepKey = payload && typeof payload.stepKey === "string" ? payload.stepKey : "";
    const revision = payload?.config?.sessionRevision;
    if (staleSession(revision) || sessionBlockedReason()) {
        return { accepted: false, message: "The active session changed. Retry from the current account." };
    }
    const permissionCheck = await ensureWorkflowPermissions(stepKey, payload ? payload.config : null);
    if (!permissionCheck.ok) {
        return {
            accepted: false,
            message: permissionCheck.message || "Unable to access workflow paths.",
            elevationRequested: Boolean(permissionCheck.elevationRequested)
        };
    }

    if (staleSession(revision) || sessionBlockedReason()) {
        return { accepted: false, message: "The active session changed. Retry from the current account." };
    }
    const plan = buildStepPlan(stepKey, payload ? payload.config : null, permissionCheck);
    if (!plan.accepted) {
        return {
            accepted: false,
            message: plan.message || "Unable to prepare workflow step."
        };
    }

    return startProcessRun(plan);
});

handleDesktopIpc("desktop:stop-workflow-step", async () => {
    const { stopped, runId, message } = stopActiveRun();
    return { stopped, runId, message };
});

if (!app.requestSingleInstanceLock()) {
    app.quit();
} else {
    app.whenReady().then(() => {
        // Establish the configured workspace from saved settings at startup:
        // a previously configured workspace is validated and usable without
        // any additional interaction. Refusals are logged with their reason.
        try {
            const restored = validateAndConfigureWorkspace(loadSettingsFromDisk().downloadRoot);
            if (!restored.ok && restored.message !== "No workspace configured. Enter a download folder path or use Browse to select one.") {
                console.error(`[workspace] The configured workspace was not restored: ${restored.message}`);
            }
        } catch (_error) {
            // No saved settings yet — first launch with an empty field.
        }
        createMainWindow();
        app.on("activate", () => {
            if (BrowserWindow.getAllWindows().length === 0) {
                createMainWindow();
            }
        });
    });
}

app.on("before-quit", (event) => {
    if (!activeRun) return;
    event.preventDefault();
    stopActiveRun().completed?.then((stopped) => {
        if (stopped) app.quit();
    });
});

app.on("window-all-closed", () => {
    if (process.platform !== "darwin") {
        app.quit();
    }
});
