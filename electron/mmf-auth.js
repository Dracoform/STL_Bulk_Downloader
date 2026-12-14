const { BrowserWindow, session } = require("electron");
const { scopedCookieHeader, SESSION_COOKIE_NAMES } = require("./mmf-request-policy");

// ---------------------------------------------------------------------------
// Diagnostic variants (opt-in). Each flag re-enables exactly ONE pre-2.0.14
// hardening behavior so a live session can identify which restriction breaks
// legitimate MMF auth. "baselineSequence" enables all of them together as a
// controlled reference implementation of the original authentication sequence.
// They are off by default and do not weaken filesystem, download-integrity or
// credential-storage controls. Variants can also be selected at runtime from
// the GUI (setMmfAuthVariants); the partition flag needs an app restart.
// ---------------------------------------------------------------------------
function diagFlag(name) {
    if (globalThis.__mmfAuthOverrides && globalThis.__mmfAuthOverrides[name] === true) {
        return true;
    }
    return typeof process !== "undefined" && process.env?.[`MMF_AUTH_DIAG_${name.replace(/([A-Z])/g, "_$1").toUpperCase()}`] === "1";
}

const VARIANT_NAMES = ["mainWorldJwt", "globalPk", "allowAnyNavigation", "persistPartition", "baselineSequence"];

const activeVariants = {};
for (const name of VARIANT_NAMES) {
    activeVariants[name] = diagFlag(name);
}
if (activeVariants.baselineSequence) {
    activeVariants.mainWorldJwt = true;
    activeVariants.globalPk = true;
    activeVariants.allowAnyNavigation = true;
    activeVariants.persistPartition = true;
}

const initialPartitionPersistent = activeVariants.persistPartition;
const MMF_PARTITION = initialPartitionPersistent ? "persist:mmf-auth" : "mmf-auth";
let partitionNeedsRestart = false;

function variantOn(name) {
    return Boolean(activeVariants[name]);
}

function setMmfAuthVariants(selection) {
    const requested = typeof selection === "string" ? { [selection]: true } : (selection || {});
    for (const name of VARIANT_NAMES) {
        if (typeof requested[name] === "boolean") {
            activeVariants[name] = requested[name];
        }
    }
    if (activeVariants.baselineSequence) {
        activeVariants.mainWorldJwt = true;
        activeVariants.globalPk = true;
        activeVariants.allowAnyNavigation = true;
    }
    if (activeVariants.persistPartition && !initialPartitionPersistent) {
        partitionNeedsRestart = true;
        recordAuthEvent("variant", "partition-needs-restart");
    }
    recordAuthEvent("variant", "set", "", { active: { ...activeVariants } });
    return { variants: { ...activeVariants }, partitionNeedsRestart };
}

// Sanitized auth event log: origins and reason codes only. Never credentials,
// query strings, signed URLs, or token values.
const authLog = [];
const AUTH_LOG_LIMIT = 40;

function originOnly(url) {
    if (typeof url !== "string" || !url) {
        return "";
    }
    try {
        return new URL(url).origin;
    } catch (_error) {
        return "invalid-url";
    }
}

function navigationRejectReason(url) {
    if (typeof url !== "string") {
        return "invalid-url";
    }
    try {
        const parsed = new URL(url);
        if (parsed.protocol !== "https:") {
            return "insecure-scheme";
        }
        if (parsed.username || parsed.password) {
            return "embedded-credentials";
        }
        if (parsed.origin !== MMF_ORIGIN) {
            return "origin-mismatch";
        }
        return "allowed";
    } catch (_error) {
        return "invalid-url";
    }
}

function recordAuthEvent(kind, reason, url, extra = {}) {
    authLog.push({
        at: new Date().toISOString().slice(11, 23),
        kind,
        reason,
        origin: originOnly(url),
        ...extra
    });
    if (authLog.length > AUTH_LOG_LIMIT) {
        authLog.splice(0, authLog.length - AUTH_LOG_LIMIT);
    }
}

function getMmfAuthDiagnostics() {
    return {
        variants: { ...activeVariants },
        log: authLog.slice()
    };
}

const MMF_ORIGIN = "https://www.myminifactory.com";
const MMF_HOME_URL = "https://www.myminifactory.com/";
const MMF_LOGIN_URL = "https://www.myminifactory.com/login";
const SHOP_MANAGER_HOST = "api-shop-manager.myminifactory.com";
const PAGE_LOAD_TIMEOUT_MS = 45000;
const SCOPED_DOMAINS = new Set(["www.myminifactory.com", ".www.myminifactory.com", ".myminifactory.com"]);

let loginWindow = null;
let authGeneration = 0;
let cookieRevision = 0;
let globalCapturedPublishableKey = "";
const authWindows = new Set();
const allowedAuthContents = new Map();
const capturedPublishableKeys = new Map();
const navigationRevisions = new WeakMap();

// The storefront writes its JWT to localStorage asynchronously after the load
// event (hydration), so a single read right after did-finish-load can see an
// empty token even for a valid session. Retry for a short budget while the
// page and cookies stay stable. Tests can shrink this via __mmfAuthOverrides.
const JWT_READ_ATTEMPTS = Number(globalThis.__mmfAuthOverrides?.jwtReadAttempts) || 10;
const JWT_READ_DELAY_MS = 500;

function getMmfSession() {
    return session.fromPartition(MMF_PARTITION);
}

function isMmfPage(url) {
    try {
        const parsed = new URL(url);
        return parsed.protocol === "https:" && parsed.origin === MMF_ORIGIN && !parsed.username && !parsed.password;
    } catch (_error) {
        return false;
    }
}

function createMmfWindow(options) {
    const mmfSession = getMmfSession();
    mmfSession.setPermissionCheckHandler(() => false);
    mmfSession.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
    const window = new BrowserWindow({
        ...options,
        webPreferences: {
            partition: MMF_PARTITION,
            contextIsolation: true,
            nodeIntegration: false,
            sandbox: true
        }
    });
    const check = (event, legacyUrl, kind) => {
        const url = event.url ?? legacyUrl;
        const reason = navigationRejectReason(url);
        if (variantOn("allowAnyNavigation")) {
            recordAuthEvent(kind, reason === "allowed" ? "allowed-gate-disabled" : "allowed-gate-disabled", url);
            return;
        }
        recordAuthEvent(kind, reason, url);
        if (reason !== "allowed") {
            event.preventDefault();
        }
    };
    window.webContents.on("will-navigate", (event, legacyUrl) => check(event, legacyUrl, "main-navigation"));
    window.webContents.on("will-frame-navigate", (event, legacyUrl) => check(event, legacyUrl, "frame-navigation"));
    window.webContents.on("will-redirect", (event, legacyUrl) => check(event, legacyUrl, "redirect"));
    window.webContents.setWindowOpenHandler((details) => {
        recordAuthEvent("popup", "denied", details?.url);
        return { action: "deny" };
    });
    authWindows.add(window);
    const { webContents } = window;
    allowedAuthContents.set(webContents.id, webContents);
    navigationRevisions.set(webContents, 0);
    webContents.on("did-start-navigation", (_event, _url, _inPlace, isMainFrame) => {
        if (isMainFrame === false) return;
        navigationRevisions.set(webContents, navigationRevisions.get(webContents) + 1);
        if (variantOn("globalPk")) {
            recordAuthEvent("api-key", "kept-across-navigation", webContents.getURL());
            return;
        }
        capturedPublishableKeys.delete(webContents.id);
    });
    window.once("closed", () => {
        authWindows.delete(window);
        allowedAuthContents.delete(webContents.id);
        capturedPublishableKeys.delete(webContents.id);
    });
    return window;
}

function ensurePublishableKeyCapture() {
    const mmfSession = getMmfSession();

    if (mmfSession.__mmfPublishableCaptureInstalled) {
        return;
    }

    mmfSession.__mmfPublishableCaptureInstalled = true;
    mmfSession.cookies.on?.("changed", (_event, entry) => {
        if (isScopedCookie(entry)) cookieRevision++;
    });
    mmfSession.webRequest.onBeforeSendHeaders(
        { urls: [`https://${SHOP_MANAGER_HOST}/*`] },
        (details, callback) => {
            const headers = details.requestHeaders || {};
            const contents = allowedAuthContents.get(details.webContentsId);
            const key = Object.entries(headers).find(([name]) => name.toLowerCase() === "x-publishable-api-key")?.[1];

            if (variantOn("globalPk") && typeof key === "string" && key) {
                globalCapturedPublishableKey = key;
                recordAuthEvent("api-key", "captured-global", details.url, { bound: false });
            } else if (!contents) {
                recordAuthEvent("api-key", "no-window", details.url, { bound: false });
            } else if (contents.isDestroyed()) {
                recordAuthEvent("api-key", "window-destroyed", details.url);
            } else if (!isMmfPage(contents.getURL())) {
                recordAuthEvent("api-key", "page-origin-mismatch", details.url, { pageOrigin: originOnly(contents.getURL()) });
            } else if (contents.mainFrame && details.frame !== contents.mainFrame) {
                recordAuthEvent("api-key", "not-main-frame", details.url);
            } else if (!(typeof details.url === "string" && details.url.startsWith(`https://${SHOP_MANAGER_HOST}/`))) {
                recordAuthEvent("api-key", "unexpected-host", details.url);
            } else if (!(typeof key === "string" && key)) {
                recordAuthEvent("api-key", "missing-header", details.url);
            } else {
                capturedPublishableKeys.set(contents.id, key);
                recordAuthEvent("api-key", "captured", details.url, { bound: true });
            }

            callback({ requestHeaders: headers });
        }
    );
}

function isScopedCookie(entry) {
    return entry?.secure && entry.path === "/" && SCOPED_DOMAINS.has(entry.domain)
        && SESSION_COOKIE_NAMES.includes(entry.name);
}

async function getAllMmfCookies() {
    // All supported cookie-bearing API and download routes use this exact
    // first-party origin. Root cookies apply to every supported path.
    const allCookies = await getMmfSession().cookies.get({ url: MMF_HOME_URL, secure: true });
    return allCookies.filter((entry) => isScopedCookie(entry)
        && typeof entry.value === "string" && /^[^\s;,\x00-\x1f\x7f]+$/.test(entry.value));
}

function hasSessionCookies(cookies) {
    return Boolean(buildCookieHeader(cookies));
}

function buildCookieHeader(cookies) {
    return scopedCookieHeader(cookies.map(({ name, value }) => `${name}=${value}`).join("; "));
}

function profileUrlForUsername(account) {
    const username = typeof account?.username === "string" ? account.username.trim() : "";
    if (!/^\d+$/.test(account?.id || "") || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(username)) {
        return "";
    }
    return `${MMF_ORIGIN}/users/${encodeURIComponent(username)}`;
}

function jwtReadScript() {
    return `(() => {
        if (location.protocol !== "https:" || location.origin !== ${JSON.stringify(MMF_ORIGIN)}) {
            return "null";
        }
        let keyNames = [];
        let sessionKeyNames = [];
        let medusaKeyPresent = false;
        try {
            keyNames = Object.keys(localStorage).slice(0, 40);
            sessionKeyNames = Object.keys(sessionStorage).slice(0, 20);
            medusaKeyPresent = localStorage.getItem("medusa_auth_token") !== null;
        } catch (_error) {
            return JSON.stringify({ medusaJwt: "", censusError: "storage-unreadable" });
        }
        return JSON.stringify({
            medusaJwt: localStorage.getItem("medusa_auth_token") || "",
            medusaKeyPresent,
            keyNames,
            sessionKeyNames
        });
    })()`;
}

async function readLocalStorageSnapshot(webContents) {
    if (!webContents || webContents.isDestroyed()) {
        recordAuthEvent("jwt-read", "window-destroyed", webContents?.getURL?.() ?? "");
        return null;
    }

    const initialUrl = webContents.getURL();
    if (!isMmfPage(initialUrl)) {
        recordAuthEvent("jwt-read", "page-origin-mismatch", initialUrl, { pageOrigin: originOnly(initialUrl) });
        return null;
    }
    const revision = navigationRevisions.get(webContents);
    const isCurrent = () => !webContents.isDestroyed() && webContents.getURL() === initialUrl
        && navigationRevisions.get(webContents) === revision;

    try {
        const raw = await webContents.executeJavaScriptInIsolatedWorld(1001, [{ code: jwtReadScript() }]);
        if (!isCurrent()) {
            recordAuthEvent("jwt-read", "navigation-changed", initialUrl);
            return null;
        }
        const parsed = JSON.parse(raw);
        if (!parsed) {
            recordAuthEvent("jwt-read", "origin-null-response", initialUrl);
            return null;
        }
        const isolatedJwt = typeof parsed.medusaJwt === "string" ? parsed.medusaJwt.trim() : "";
        recordAuthEvent("jwt-read", isolatedJwt ? "isolated-world-present" : "isolated-world-empty", initialUrl);
        if (parsed.censusError) {
            recordAuthEvent("key-census", parsed.censusError, initialUrl);
        } else {
            // Names only, never values — this answers whether MMF still keeps
            // its token under the expected localStorage key at all.
            recordAuthEvent("key-census",
                parsed.medusaKeyPresent ? "medusa-key-present" : "medusa-key-absent",
                initialUrl,
                {
                    keyNames: Array.isArray(parsed.keyNames) ? parsed.keyNames : [],
                    sessionKeyNames: Array.isArray(parsed.sessionKeyNames) ? parsed.sessionKeyNames : []
                });
        }

        // Diagnostic variant: also read through the page's main world (the
        // baseline mechanism) to isolate isolated-world storage visibility.
        let mainWorldJwt = "";
        if (variantOn("mainWorldJwt")) {
            try {
                const mainRaw = await webContents.executeJavaScript(jwtReadScript(), true);
                if (!isCurrent()) {
                    recordAuthEvent("jwt-read", "navigation-changed-main-world", initialUrl);
                    return null;
                }
                const mainParsed = JSON.parse(mainRaw);
                mainWorldJwt = typeof mainParsed?.medusaJwt === "string" ? mainParsed.medusaJwt.trim() : "";
                recordAuthEvent("jwt-read", mainWorldJwt ? "main-world-present" : "main-world-empty", initialUrl);
            } catch (error) {
                recordAuthEvent("jwt-read", `main-world-error:${error?.name || "unknown"}`, initialUrl);
            }
        }

        return {
            medusaJwt: isolatedJwt || mainWorldJwt,
            mainWorldJwt,
            publishableKey: capturedPublishableKeys.get(webContents.id)
                || (variantOn("globalPk") ? globalCapturedPublishableKey : ""),
            isCurrent
        };
    } catch (error) {
        recordAuthEvent("jwt-read", `isolated-world-error:${error?.name || "unknown"}`, initialUrl);
        return null;
    }
}

function waitForPageLoad(webContents, timeoutMs = PAGE_LOAD_TIMEOUT_MS) {
    return new Promise((resolve) => {
        if (!webContents || webContents.isDestroyed()) {
            resolve({ timedOut: true });
            return;
        }

        if (!webContents.isLoading()) {
            resolve({ timedOut: false });
            return;
        }

        let settled = false;

        const finish = (timedOut) => {
            if (settled) {
                return;
            }

            settled = true;
            clearTimeout(timer);
            webContents.removeListener("did-finish-load", onLoad);
            webContents.removeListener("did-stop-loading", onStop);
            resolve({ timedOut });
        };

        const onLoad = () => finish(false);
        const onStop = () => finish(false);
        const timer = setTimeout(() => finish(true), timeoutMs);

        webContents.once("did-finish-load", onLoad);
        webContents.once("did-stop-loading", onStop);
    });
}

async function readStableBrowserSession(expectedCookie, generation) {
    const visible = loginWindow && !loginWindow.isDestroyed() ? loginWindow : null;
    const window = visible || createMmfWindow({ show: false });
    try {
        if (!visible) await window.loadURL(MMF_HOME_URL);
        const { webContents } = window;
        const { timedOut } = await waitForPageLoad(webContents);
        if (timedOut || generation !== authGeneration) return null;

        // Re-read until the JWT appears or the retry budget is spent; every
        // attempt re-verifies URL and navigation revision, so a navigation or
        // a destroyed window ends the loop with a null snapshot.
        let snapshot = null;
        for (let attempt = 0; attempt < JWT_READ_ATTEMPTS; attempt++) {
            if (generation !== authGeneration) return null;
            snapshot = await readLocalStorageSnapshot(webContents);
            if (!snapshot) return null;
            if (snapshot.medusaJwt) break;
            if (attempt + 1 < JWT_READ_ATTEMPTS) await delay(JWT_READ_DELAY_MS);
        }
        if (generation !== authGeneration) return null;

        const finalCookie = buildCookieHeader(await getAllMmfCookies());
        if (finalCookie !== expectedCookie || !snapshot.isCurrent()) return null;
        return snapshot;
    } catch (_error) {
        return null;
    } finally {
        if (!visible && !window.isDestroyed()) window.close();
    }
}

function delay(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

async function resolveMmfBrowseUrl(account = null, options = {}) {
    const forceLogin = Boolean(options && options.forceLogin);

    if (forceLogin) {
        return {
            url: MMF_LOGIN_URL,
            mode: "login"
        };
    }

    const mmfCookies = await getAllMmfCookies();

    if (!hasSessionCookies(mmfCookies)) {
        return {
            url: MMF_LOGIN_URL,
            mode: "login"
        };
    }

    const profileUrl = profileUrlForUsername(account);
    const matchesActiveCookie = options.expectedCookie === undefined || buildCookieHeader(mmfCookies) === options.expectedCookie;
    if (profileUrl && matchesActiveCookie) {
        return {
            url: profileUrl,
            mode: "profile"
        };
    }

    return {
        url: MMF_HOME_URL,
        mode: "home"
    };
}

async function openMmfLoginWindow(account = null, options = {}) {
    ensurePublishableKeyCapture();
    const generation = authGeneration;
    const target = await resolveMmfBrowseUrl(account, options);
    if (generation !== authGeneration || options.isCurrent?.() === false) {
        return { ok: false, message: "The browser session changed. Try signing in again." };
    }

    if (loginWindow && !loginWindow.isDestroyed()) {
        loginWindow.focus();
        if (loginWindow.webContents.getURL() !== target.url) {
            await loginWindow.loadURL(target.url);
        }

        return {
            ok: true,
            mode: target.mode,
            url: target.url
        };
    }

    loginWindow = createMmfWindow({
        width: 1080,
        height: 820,
        minWidth: 900,
        minHeight: 640,
        title: target.mode === "login" ? "Sign in to MyMiniFactory" : "MyMiniFactory",
        autoHideMenuBar: true,
        show: false
    });

    loginWindow.once("ready-to-show", () => {
        if (loginWindow && !loginWindow.isDestroyed()) {
            loginWindow.show();
            loginWindow.focus();
        }
    });

    loginWindow.on("closed", () => {
        loginWindow = null;
    });

    await loginWindow.loadURL(target.url);

    return {
        ok: true,
        mode: target.mode,
        url: target.url
    };
}

function closeMmfLoginWindow() {
    if (loginWindow && !loginWindow.isDestroyed()) {
        loginWindow.close();
    }

    loginWindow = null;
}

async function clearMmfBrowserSession() {
    authGeneration++;
    capturedPublishableKeys.clear();
    globalCapturedPublishableKey = "";
    for (const window of authWindows) {
        if (!window.isDestroyed()) window.destroy();
    }
    loginWindow = null;

    // Clear the old persistent partition too, but never use it for sign-in.
    const clearPartition = async (partition) => {
        try {
            const browserSession = session.fromPartition(partition);
            const [storage, cache] = await Promise.allSettled([
                Promise.resolve().then(() => browserSession.clearStorageData()),
                Promise.resolve().then(() => browserSession.clearCache())
            ]);
            return { storage: storage.status === "fulfilled", cache: cache.status === "fulfilled" };
        } catch (_error) {
            return { storage: false, cache: false };
        }
    };
    const [browser, legacyBrowser] = await Promise.all([
        clearPartition(MMF_PARTITION),
        clearPartition("persist:mmf-auth")
    ]);
    return { browser, legacyBrowser, ok: browser.storage && browser.cache && legacyBrowser.storage && legacyBrowser.cache };
}

function captureDiagnostics({ storage, pageInitialized, cookieNames }) {
    // Sanitized: presence booleans and cookie NAMES only — never values.
    return {
        cookiesPresent: Boolean(cookieNames?.length),
        cookieNames: Array.isArray(cookieNames) ? cookieNames : [],
        jwtPresent: Boolean(storage?.medusaJwt),
        publishableKeyPresent: Boolean(storage?.publishableKey),
        pageInitialized: Boolean(pageInitialized)
    };
}

function failureResult(stage, message, extra = {}) {
    const { storage, pageInitialized, cookieNames, ...rest } = extra;
    return {
        ok: false,
        failedStage: stage,
        message,
        ...(storage ? {
            medusaJwt: "",
            medusaPublishableKey: "",
            diagnostics: captureDiagnostics({ storage, pageInitialized, cookieNames })
        } : { diagnostics: captureDiagnostics({ storage: null, pageInitialized, cookieNames }) }),
        authLog: getMmfAuthDiagnostics().log,
        diagnosticVariants: getMmfAuthDiagnostics().variants,
        ...rest
    };
}

async function captureMmfSession() {
    ensurePublishableKeyCapture();
    const generation = authGeneration;
    const initialCookieRevision = cookieRevision;
    const mmfCookies = await getAllMmfCookies();
    if (generation !== authGeneration) {
        return { ok: false, message: "The browser session changed during capture." };
    }
    const cookie = buildCookieHeader(mmfCookies);
    const cookieNames = mmfCookies.map((entry) => entry.name).sort();

    // Cookie census across the whole partition (names only): shows whether
    // MMF now keeps its auth state in cookies instead of localStorage.
    try {
        const allCookies = await getMmfSession().cookies.get({});
        recordAuthEvent("cookie-census", "names", "", {
            cookieNames: allCookies.map((entry) => entry.name).filter((name) => typeof name === "string").slice(0, 30).sort()
        });
    } catch (_error) {
        recordAuthEvent("cookie-census", "unavailable", "");
    }

    const hasPhpSessid = /(?:^|;\s*)PHPSESSID=/i.test(cookie);
    const hasCfClearance = /(?:^|;\s*)cf_clearance=/i.test(cookie);

    if (!hasPhpSessid && !hasCfClearance && mmfCookies.length === 0) {
        const opened = await openMmfLoginWindow("", { forceLogin: true });
        return failureResult("cookies-missing", "No MMF session found. Sign in in the window that opened, then click Capture session again.", {
            openedLoginWindow: true,
            browseMode: opened.mode,
            storage: null, pageInitialized: false, cookieNames
        });
    }

    if (!hasPhpSessid || !hasCfClearance) {
        const missing = [];
        if (!hasPhpSessid) {
            missing.push("PHPSESSID");
        }
        if (!hasCfClearance) {
            missing.push("cf_clearance");
        }

        if (!loginWindow || loginWindow.isDestroyed()) {
            await openMmfLoginWindow("", { forceLogin: true });
        } else {
            loginWindow.focus();
        }

        return failureResult("cookies-incomplete", `Session incomplete. Missing: ${missing.join(", ")}. Finish login in the MMF window, then capture again.`, {
            openedLoginWindow: true,
            storage: null, pageInitialized: false, cookieNames
        });
    }

    const storage = await readStableBrowserSession(cookie, generation);
    if (generation !== authGeneration) {
        return { ok: false, message: "The browser session changed during capture." };
    }
    if (!storage) {
        return failureResult("browser-session-unread", "The MMF page could not be read for capture. Try again once the MMF window shows your account.", {
            storage: {}, pageInitialized: false, cookieNames
        });
    }
    if (initialCookieRevision !== cookieRevision) {
        return failureResult("browser-session-changed", "The browser session changed during capture.", {
            storage, pageInitialized: true, cookieNames
        });
    }
    if (!cookie) {
        return failureResult("cookies-ambiguous", "The browser returned ambiguous session cookies. Sign in again, then capture.", {
            storage, pageInitialized: true, cookieNames
        });
    }

    if (!storage.medusaJwt) {
        // Do not open a second window while the user's login window is up.
        if (generation === authGeneration && (!loginWindow || loginWindow.isDestroyed())) {
            await openMmfLoginWindow("", {});
        }
        return failureResult("jwt-empty", "The MMF page did not expose its Medusa JWT. Browse to your MMF profile page in the MMF window, wait for it to finish loading, then capture again.", {
            openedLoginWindow: Boolean(loginWindow && !loginWindow.isDestroyed()),
            storage, pageInitialized: true, cookieNames
        });
    }

    if (!storage.publishableKey) {
        return failureResult("publishable-key-empty", "The publishable API key was not seen yet. Browse to your MMF profile page in the MMF window, wait for it to finish loading, then capture again.", {
            storage, pageInitialized: true, cookieNames
        });
    }

    return {
        ok: true,
        cookie,
        medusaJwt: storage.medusaJwt,
        mainWorldJwt: storage.mainWorldJwt || "",
        medusaPublishableKey: storage.publishableKey,
        hasMedusaJwt: Boolean(storage.medusaJwt),
        hasPublishableKey: Boolean(storage.publishableKey),
        cookieNames,
        capturedAt: new Date().toISOString(),
        diagnostics: captureDiagnostics({ storage, pageInitialized: true, cookieNames }),
        authLog: getMmfAuthDiagnostics().log,
        diagnosticVariants: getMmfAuthDiagnostics().variants
    };
}

async function probeMmfSessionCookies() {
    const mmfCookies = await getAllMmfCookies();
    return {
        ok: true,
        valid: hasSessionCookies(mmfCookies),
        cookieNames: mmfCookies.map((entry) => entry.name).sort()
    };
}

module.exports = {
    openMmfLoginWindow,
    closeMmfLoginWindow,
    captureMmfSession,
    clearMmfBrowserSession,
    probeMmfSessionCookies,
    getMmfSession,
    getMmfAuthDiagnostics,
    setMmfAuthVariants,
    buildCookieHeader,
    getAllMmfCookies
};
