const { BrowserWindow, session } = require("electron");
const { scopedCookieHeader, SESSION_COOKIE_NAMES } = require("./mmf-request-policy");

const MMF_PARTITION = "mmf-auth";
const MMF_ORIGIN = "https://www.myminifactory.com";
const MMF_HOME_URL = "https://www.myminifactory.com/";
const MMF_LOGIN_URL = "https://www.myminifactory.com/login";
const SHOP_MANAGER_HOST = "api-shop-manager.myminifactory.com";
const PAGE_LOAD_TIMEOUT_MS = 45000;

let loginWindow = null;
const allowedAuthContents = new Map();
const capturedPublishableKeys = new Map();

function getMmfSession() {
    return session.fromPartition(MMF_PARTITION);
}

function isMmfPage(url) {
    try {
        const parsed = new URL(url);
        return parsed.origin === MMF_ORIGIN && !parsed.username && !parsed.password;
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
    const check = (event, legacyUrl) => {
        if (!isMmfPage(event.url ?? legacyUrl)) {
            event.preventDefault();
        }
    };
    window.webContents.on("will-navigate", check);
    window.webContents.on("will-frame-navigate", check);
    window.webContents.on("will-redirect", check);
    window.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
    const { webContents } = window;
    allowedAuthContents.set(webContents.id, webContents);
    webContents.on("did-start-navigation", () => capturedPublishableKeys.delete(webContents.id));
    window.once("closed", () => {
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
    mmfSession.webRequest.onBeforeSendHeaders(
        { urls: [`https://${SHOP_MANAGER_HOST}/*`] },
        (details, callback) => {
            const headers = details.requestHeaders || {};
            const contents = allowedAuthContents.get(details.webContentsId);
            const key = Object.entries(headers).find(([name]) => name.toLowerCase() === "x-publishable-api-key")?.[1];

            if (contents && !contents.isDestroyed() && isMmfPage(contents.getURL())
                && typeof details.url === "string" && details.url.startsWith(`https://${SHOP_MANAGER_HOST}/`)
                && typeof key === "string" && key) {
                capturedPublishableKeys.set(contents.id, key);
            }

            callback({ requestHeaders: headers });
        }
    );
}

async function getAllMmfCookies() {
    // All supported cookie-bearing API and download routes use this exact
    // first-party origin. Root cookies apply to every supported path.
    const allCookies = await getMmfSession().cookies.get({ url: MMF_HOME_URL, secure: true });
    const allowedDomains = new Set(["www.myminifactory.com", ".www.myminifactory.com", ".myminifactory.com"]);
    return allCookies.filter((entry) => entry?.secure && entry.path === "/"
        && allowedDomains.has(entry.domain) && SESSION_COOKIE_NAMES.includes(entry.name)
        && typeof entry.value === "string" && /^[^\s;,\x00-\x1f\x7f]+$/.test(entry.value));
}

function hasSessionCookies(cookies) {
    return Boolean(buildCookieHeader(cookies));
}

function buildCookieHeader(cookies) {
    return scopedCookieHeader(cookies.map(({ name, value }) => `${name}=${value}`).join("; "));
}

function profileUrlForUsername(username) {
    const normalized = String(username || "").trim();
    if (!normalized) {
        return "";
    }

    return `https://www.myminifactory.com/users/${encodeURIComponent(normalized)}`;
}

async function readLocalStorageSnapshot(webContents) {
    if (!webContents || webContents.isDestroyed()) {
        return {
            medusaJwt: "",
            username: ""
        };
    }

    const initialUrl = webContents.getURL();
    if (!isMmfPage(initialUrl)) {
        return { medusaJwt: "", username: "" };
    }

    try {
        const raw = await webContents.executeJavaScriptInIsolatedWorld(1001, [{ code: `(() => {
            if (location.origin !== ${JSON.stringify(MMF_ORIGIN)}) {
                return "{}";
            }
            const read = (key) => {
                try {
                    return localStorage.getItem(key) || "";
                } catch (_error) {
                    return "";
                }
            };

            let username = read("mmf_username") || read("username") || "";
            const pathMatch = window.location.pathname.match(/\\/users\\/([^/]+)/i);
            if (pathMatch && pathMatch[1]) {
                username = pathMatch[1];
            }

            if (!username) {
                const profileLink = document.querySelector('a[href*="/users/"]');
                if (profileLink) {
                    const linkMatch = profileLink.getAttribute("href").match(/\\/users\\/([^/?#]+)/i);
                    if (linkMatch && linkMatch[1]) {
                        username = linkMatch[1];
                    }
                }
            }

            return JSON.stringify({
                medusaJwt: read("medusa_auth_token"),
                username
            });
        })()` }]);

        if (webContents.isDestroyed() || webContents.getURL() !== initialUrl) {
            return { medusaJwt: "", username: "" };
        }
        const parsed = JSON.parse(raw);
        return {
            medusaJwt: typeof parsed.medusaJwt === "string" ? parsed.medusaJwt.trim() : "",
            username: typeof parsed.username === "string" ? parsed.username.trim() : "",
            publishableKey: capturedPublishableKeys.get(webContents.id) || ""
        };
    } catch (_error) {
        return {
            medusaJwt: "",
            username: ""
        };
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

async function readLocalStorageWithFallback() {
    if (loginWindow && !loginWindow.isDestroyed()) {
        const { webContents } = loginWindow;
        const { timedOut } = await waitForPageLoad(webContents);
        return timedOut ? { medusaJwt: "", username: "" } : readLocalStorageSnapshot(webContents);
    }

    const tempWindow = createMmfWindow({ show: false });
    try {
        await tempWindow.loadURL(MMF_HOME_URL);
        const { timedOut } = await waitForPageLoad(tempWindow.webContents);
        return timedOut ? { medusaJwt: "", username: "" } : await readLocalStorageSnapshot(tempWindow.webContents);
    } catch (_error) {
        return { medusaJwt: "", username: "" };
    } finally {
        if (!tempWindow.isDestroyed()) {
            tempWindow.close();
        }
    }
}

async function resolveMmfBrowseUrl(preferredUsername = "", options = {}) {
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

    const username = String(preferredUsername || "").trim();
    if (username) {
        return {
            url: profileUrlForUsername(username),
            mode: "profile"
        };
    }

    return {
        url: MMF_HOME_URL,
        mode: "home"
    };
}

async function openMmfLoginWindow(preferredUsername = "", options = {}) {
    ensurePublishableKeyCapture();
    const target = await resolveMmfBrowseUrl(preferredUsername, options);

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
    const mmfSession = getMmfSession();

    await mmfSession.clearStorageData();
    await mmfSession.clearCache();
    capturedPublishableKeys.clear();
    closeMmfLoginWindow();

    return { ok: true };
}

async function captureMmfSession() {
    ensurePublishableKeyCapture();

    const mmfCookies = await getAllMmfCookies();
    const cookie = buildCookieHeader(mmfCookies);
    const cookieNames = mmfCookies.map((entry) => entry.name).sort();

    const hasPhpSessid = /(?:^|;\s*)PHPSESSID=/i.test(cookie);
    const hasCfClearance = /(?:^|;\s*)cf_clearance=/i.test(cookie);

    if (!hasPhpSessid && !hasCfClearance && mmfCookies.length === 0) {
        const opened = await openMmfLoginWindow("", { forceLogin: true });
        return {
            ok: false,
            openedLoginWindow: true,
            message: "No MMF session found. Sign in in the window that opened, then click Capture session again.",
            cookieNames,
            browseMode: opened.mode
        };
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

        return {
            ok: false,
            openedLoginWindow: true,
            message: `Session incomplete. Missing: ${missing.join(", ")}. Finish login in the MMF window, then capture again.`,
            cookieNames
        };
    }

    const storage = await readLocalStorageWithFallback();

    return {
        ok: true,
        cookie,
        medusaJwt: storage.medusaJwt,
        medusaUsername: storage.username,
        medusaPublishableKey: storage.publishableKey || "",
        hasMedusaJwt: Boolean(storage.medusaJwt),
        hasPublishableKey: Boolean(storage.publishableKey),
        cookieNames,
        capturedAt: new Date().toISOString()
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
    buildCookieHeader,
    getAllMmfCookies
};
