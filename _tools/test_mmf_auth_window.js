const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const { readFileSync } = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");

function loadAuth({ capture, onLoad, cookies, legacyCacheFailure = false, overrides = {}, mainWorldCapture } = {}) {
    const windows = [];
    const partitions = [];
    const browserSession = {
        webRequest: { onBeforeSendHeaders(_filter, handler) { browserSession.observe = handler; } },
        cookies: {
            get: async (filter) => {
                if (filter && filter.url) {
                    assert.equal(filter.url, "https://www.myminifactory.com/");
                    assert.equal(filter.secure, true);
                    return cookies ?? [
                        { name: "PHPSESSID", value: "fixture-php", domain: "www.myminifactory.com", path: "/", secure: true },
                        { name: "cf_clearance", value: "fixture-cf", domain: "www.myminifactory.com", path: "/", secure: true }
                    ];
                }
                // Census: the whole partition, names reported only.
                return [
                    ...(cookies ?? [
                        { name: "PHPSESSID", value: "fixture-php", domain: "www.myminifactory.com", path: "/", secure: true },
                        { name: "cf_clearance", value: "fixture-cf", domain: "www.myminifactory.com", path: "/", secure: true }
                    ]),
                    { name: "mmf-consent", value: "fixture-consent", domain: ".myminifactory.com", path: "/" }
                ];
            }
        },
        async clearStorageData() {},
        async clearCache() {},
        setPermissionCheckHandler(handler) { this.check = handler; },
        setPermissionRequestHandler(handler) { this.request = handler; }
    };
    class Window extends EventEmitter {
        constructor(options) {
            super();
            this.options = options;
            this.webContents = Object.assign(new EventEmitter(), {
                id: windows.length + 1,
                getURL: () => this.url,
                isDestroyed: () => Boolean(this.closed),
                isLoading: () => false,
                setWindowOpenHandler: (handler) => { this.openHandler = handler; },
                executeJavaScript: async (code) => mainWorldCapture
                    ? mainWorldCapture(this.webContents, code)
                    : JSON.stringify({ medusaJwt: "" }),
                executeJavaScriptInIsolatedWorld: async (_world, [{ code }]) => capture
                    ? capture(this.webContents, code, browserSession) : JSON.stringify({ medusaJwt: "fixture-jwt", username: "fixture-user" })
            });
            windows.push(this);
        }
        async loadURL(url) { this.url = url; onLoad?.(this); }
        isDestroyed() { return Boolean(this.closed); }
        focus() {}
        close() { this.closed = true; this.emit("closed"); }
        destroy() { this.close(); }
    }
    const module = { exports: {} };
    const electron = {
        BrowserWindow: Window,
        session: { fromPartition: (partition) => {
            partitions.push(partition);
            if (partition === "persist:mmf-auth" && legacyCacheFailure) {
                return { ...browserSession, async clearCache() { throw new Error("fixture cache failure"); } };
            }
            return browserSession;
        } }
    };
    const filename = path.resolve(__dirname, "../electron/mmf-auth.js");
    const code = readFileSync(filename, "utf8");
    vm.runInNewContext(code, { require: (name) => {
        if (name === "electron") {
            return electron;
        }
        return require(path.resolve(path.dirname(filename), name));
    }, module, URL, setTimeout, clearTimeout, __mmfAuthOverrides: { jwtReadAttempts: 2, ...overrides } }, { filename });
    return { auth: module.exports, windows, browserSession, partitions };
}

test("login and fallback windows are sandboxed, use ephemeral state and deny foreign navigation and permissions", async () => {
    const visible = loadAuth();
    await visible.auth.openMmfLoginWindow("", { forceLogin: true });
    const window = visible.windows[0];
    assert.equal(window.options.webPreferences.sandbox, true);
    assert.equal(window.options.webPreferences.contextIsolation, true);
    assert.equal(window.options.webPreferences.nodeIntegration, false);
    assert.equal(window.options.webPreferences.partition, "mmf-auth");

    for (const event of ["will-navigate", "will-frame-navigate", "will-redirect"]) {
        for (const url of ["https://www.myminifactory.com/login", "https://example.invalid/", "http://www.myminifactory.com/"]) {
            let prevented = false;
            window.webContents.emit(event, { url, preventDefault: () => { prevented = true; } });
            assert.equal(prevented, url !== "https://www.myminifactory.com/login");
        }
    }
    assert.equal(window.openHandler().action, "deny");
    assert.equal(visible.browserSession.check(), false);
    visible.browserSession.request(null, "notifications", (allowed) => assert.equal(allowed, false));

    const fallback = loadAuth();
    const fallbackResult = await fallback.auth.captureMmfSession();
    assert.equal(fallbackResult.ok, false);
    assert.equal(fallbackResult.failedStage, "publishable-key-empty");
    assert.equal(fallbackResult.medusaJwt, "");
    assert.equal(fallback.windows[0].options.show, false);
    assert.equal(fallback.windows[0].options.webPreferences.sandbox, true);
    assert.equal(fallback.windows[0].closed, true);
    assert.ok(fallback.partitions.every((partition) => !partition.startsWith("persist:")));
});

test("capture skips a foreign final origin and discards results if navigation changes during evaluation", async () => {
    const foreign = loadAuth({
        onLoad: (window) => { window.url = "https://example.invalid/"; },
        capture: () => assert.fail("Untrusted page was evaluated")
    });
    assert.equal((await foreign.auth.captureMmfSession()).medusaJwt, "");

    const changed = loadAuth({ capture: (window, code) => {
        assert.match(code, /location.origin/);
        window.url = "https://example.invalid/";
        return JSON.stringify({ medusaJwt: "transient-fixture" });
    } });
    assert.equal((await changed.auth.captureMmfSession()).medusaJwt, "");
});

test("capture includes only unambiguous root cookies for the first-party HTTPS origin", async () => {
    const cookie = (name, value, options = {}) => ({
        name, value, domain: "www.myminifactory.com", path: "/", secure: true, ...options
    });
    const good = [
        cookie("PHPSESSID", "fixture-php"),
        cookie("cf_clearance", "fixture-cf", { domain: ".myminifactory.com" }),
        cookie("PHPSESSID", "wrong-path", { path: "/download" }),
        cookie("PHPSESSID", "wrong-host", { domain: "api-shop-manager.myminifactory.com" }),
        cookie("PHPSESSID", "not-secure", { secure: false }),
        cookie("tracking", "tracking-fixture")
    ];
    const { auth } = loadAuth({ capture: (wc, _code, session) => {
        session.observe({
            url: "https://api-shop-manager.myminifactory.com/store/customers/me",
            webContentsId: wc.id,
            requestHeaders: { "X-Publishable-Api-Key": "pk-fixture" }
        }, () => {});
        return JSON.stringify({ medusaJwt: "fixture-jwt" });
    } });
    assert.equal((await auth.captureMmfSession()).cookie, "PHPSESSID=fixture-php; cf_clearance=fixture-cf");
    const ambiguous = loadAuth({ cookies: [...good, cookie("PHPSESSID", "second-fixture")] });
    const result = await ambiguous.auth.captureMmfSession();
    assert.equal(result.ok, false);
    assert.equal(result.cookie, undefined);
    assert.equal(result.partialCookie, undefined);
});

test("publishable key capture is bound to the active auth window and reset after navigation", async () => {
    const { auth, windows, browserSession } = loadAuth();
    await auth.openMmfLoginWindow("", { forceLogin: true });
    const window = windows[0];
    const request = (webContentsId, key) => browserSession.observe({
        url: "https://api-shop-manager.myminifactory.com/store/customers/me",
        webContentsId,
        requestHeaders: { "X-Publishable-Api-Key": key }
    }, () => {});
    request(window.webContents.id + 100, "foreign-fixture");
    assert.equal((await auth.captureMmfSession()).medusaPublishableKey, "");
    request(window.webContents.id, "active-fixture");
    assert.equal((await auth.captureMmfSession()).medusaPublishableKey, "active-fixture");
    window.webContents.emit("did-start-navigation");
    assert.equal((await auth.captureMmfSession()).medusaPublishableKey, "");
});

test("empty JWT or publishable key fail the capture with sanitized diagnostics", async () => {
    const empty = loadAuth({ capture: () => JSON.stringify({ medusaJwt: "" }) });
    const result = await empty.auth.captureMmfSession();
    assert.equal(result.ok, false);
    assert.equal(result.failedStage, "jwt-empty");
    assert.equal(result.medusaJwt, "");
    assert.deepEqual(JSON.parse(JSON.stringify(result.diagnostics)), {
        cookiesPresent: true,
        cookieNames: ["PHPSESSID", "cf_clearance"],
        jwtPresent: false,
        publishableKeyPresent: false,
        pageInitialized: true
    });
    // Sanitization: no credential value may appear anywhere in the result.
    assert.doesNotMatch(JSON.stringify(result), /fixture-php|fixture-cf/);

    const noKey = loadAuth();
    const keyResult = await noKey.auth.captureMmfSession();
    assert.equal(keyResult.ok, false);
    assert.equal(keyResult.failedStage, "publishable-key-empty");
    assert.equal(keyResult.medusaPublishableKey, "");
    assert.equal(keyResult.medusaJwt, "");
    assert.equal(keyResult.diagnostics.jwtPresent, true);
    assert.equal(keyResult.diagnostics.publishableKeyPresent, false);
});

test("capture retries the JWT read while the page stays stable", async () => {
    let reads = 0;
    let armed = false;
    const { auth, windows, browserSession } = loadAuth({ overrides: { jwtReadAttempts: 4 }, capture: () => {
        reads += 1;
        return JSON.stringify({ medusaJwt: armed && reads >= 2 ? "late-fixture-jwt" : "" });
    } });
    // First capture creates the hidden auth window and reports the empty JWT.
    const first = await auth.captureMmfSession();
    assert.equal(first.failedStage, "jwt-empty");
    // The first capture left the visible home-mode window open; the second
    // capture reads from it, so prime its publishable key.
    browserSession.observe({
        url: "https://api-shop-manager.myminifactory.com/store/customers/me",
        webContentsId: windows[1].webContents.id,
        requestHeaders: { "X-Publishable-Api-Key": "active-fixture" }
    }, () => {});
    reads = 0;
    armed = true;
    const second = await auth.captureMmfSession();
    assert.equal(second.ok, true);
    assert.equal(second.medusaJwt, "late-fixture-jwt");
    assert.equal(second.medusaPublishableKey, "active-fixture");
    assert.equal(second.diagnostics.jwtPresent, true);
    assert.equal(second.diagnostics.publishableKeyPresent, true);
    assert.equal(second.diagnostics.cookiesPresent, true);
});

test("navigation, popup and api-key decisions are logged with origins and reasons only", async () => {
    const { auth, windows, browserSession } = loadAuth();
    await auth.openMmfLoginWindow("", { forceLogin: true });
    const window = windows[0];

    window.webContents.emit("will-navigate", { url: "https://example.invalid/path?token=SECRET", preventDefault: () => {} });
    window.webContents.emit("will-redirect", { url: "http://www.myminifactory.com/?sig=SECRET", preventDefault: () => {} });
    window.webContents.emit("will-frame-navigate", { url: "https://www.myminifactory.com/users/x?q=SECRET", preventDefault: () => {} });
    window.openHandler({ url: "https://example.invalid/download?a=SECRET" });

    const result = await auth.captureMmfSession();
    const text = JSON.stringify(result);
    assert.doesNotMatch(text, /SECRET|[?&](token|sig|q)=/);
    const reasons = result.authLog.map((entry) => `${entry.kind}:${entry.reason}:${entry.origin}`);
    assert.ok(reasons.some((entry) => entry === "main-navigation:origin-mismatch:https://example.invalid"));
    assert.ok(reasons.some((entry) => entry === "redirect:insecure-scheme:http://www.myminifactory.com"));
    assert.ok(reasons.some((entry) => entry.startsWith("frame-navigation:allowed:https://www.myminifactory.com")));
    assert.ok(reasons.some((entry) => entry === "popup:denied:https://example.invalid"));

    // API-key decision reasons, recorded against the bound window and an
    // unbound one, must appear in a capture taken after the decisions.
    browserSession.observe({
        url: "https://api-shop-manager.myminifactory.com/store/customers/me",
        webContentsId: window.webContents.id,
        requestHeaders: {}
    }, () => {});
    browserSession.observe({
        url: "https://api-shop-manager.myminifactory.com/store/customers/me",
        webContentsId: window.webContents.id + 500,
        requestHeaders: { "X-Publishable-Api-Key": "foreign-fixture" }
    }, () => {});
    const second = await auth.captureMmfSession();
    assert.ok(second.authLog.some((entry) => entry.kind === "api-key" && entry.reason === "missing-header"));
    assert.ok(second.authLog.some((entry) => entry.kind === "api-key" && entry.reason === "no-window"));
});

test("main-world JWT diagnostic variant isolates isolated-world storage visibility", async () => {
    const { auth, windows } = loadAuth({
        overrides: { mainWorldJwt: true, jwtReadAttempts: 1 },
        capture: (wc, _code, session) => {
            session.observe({
                url: "https://api-shop-manager.myminifactory.com/store/customers/me",
                webContentsId: wc.id,
                requestHeaders: { "X-Publishable-Api-Key": "pk-fixture" }
            }, () => {});
            return JSON.stringify({ medusaJwt: "" });
        },
        mainWorldCapture: () => JSON.stringify({ medusaJwt: "main-world-fixture-jwt" })
    });
    const result = await auth.captureMmfSession();
    assert.equal(result.ok, true);
    assert.equal(result.medusaJwt, "main-world-fixture-jwt");
    assert.equal(result.mainWorldJwt, "main-world-fixture-jwt");
    assert.equal(result.diagnosticVariants.mainWorldJwt, true);
    assert.ok(result.authLog.some((entry) => entry.reason === "isolated-world-empty"));
    assert.ok(result.authLog.some((entry) => entry.reason === "main-world-present"));
    // The main-world value must never leak into the sanitized event log.
    assert.doesNotMatch(JSON.stringify(result.authLog), /main-world-fixture-jwt/);
    assert.equal(windows[0].closed, true);
});

test("global publishable key variant captures without window binding", async () => {
    const { auth, browserSession } = loadAuth({
        overrides: { globalPk: true }
    });
    await auth.openMmfLoginWindow("", { forceLogin: true });
    // A shop-manager request with no bound auth window still captures globally.
    browserSession.observe({
        url: "https://api-shop-manager.myminifactory.com/store/customers/me",
        webContentsId: 999,
        requestHeaders: { "X-Publishable-Api-Key": "global-fixture" }
    }, () => {});
    const result = await auth.captureMmfSession();
    assert.equal(result.ok, true);
    assert.equal(result.medusaPublishableKey, "global-fixture");
    assert.ok(result.authLog.some((entry) => entry.reason === "captured-global"));
});

test("navigation gate variant records disabled decisions", async () => {
    const { auth, windows } = loadAuth({ overrides: { allowAnyNavigation: true } });
    await auth.openMmfLoginWindow("", { forceLogin: true });
    const window = windows[0];
    let prevented = false;
    window.webContents.emit("will-navigate", { url: "https://example.invalid/", preventDefault: () => { prevented = true; } });
    assert.equal(prevented, false);
    const result = await auth.captureMmfSession();
    assert.ok(result.authLog.some((entry) => entry.reason === "allowed-gate-disabled"));
    assert.equal(result.diagnosticVariants.allowAnyNavigation, true);
});

test("storage and cookie censuses report key and cookie names without values", async () => {
    const { auth } = loadAuth({
        overrides: { jwtReadAttempts: 1 },
        capture: () => JSON.stringify({
            medusaJwt: "",
            medusaKeyPresent: true,
            keyNames: ["medusa_auth_token", "mmf-consent"],
            sessionKeyNames: ["mmf-scroll"]
        })
    });
    const result = await auth.captureMmfSession();
    const census = result.authLog.filter((entry) => entry.kind === "key-census");
    assert.equal(census.length, 1);
    assert.equal(census[0].reason, "medusa-key-present");
    assert.deepEqual(JSON.parse(JSON.stringify(census[0].keyNames)), ["medusa_auth_token", "mmf-consent"]);
    assert.deepEqual(JSON.parse(JSON.stringify(census[0].sessionKeyNames)), ["mmf-scroll"]);
    const cookieCensus = result.authLog.filter((entry) => entry.kind === "cookie-census");
    assert.equal(cookieCensus.length, 1);
    assert.deepEqual(JSON.parse(JSON.stringify(cookieCensus[0].cookieNames)), ["PHPSESSID", "cf_clearance", "mmf-consent"]);
    // No cookie or storage VALUE may appear in the sanitized log.
    assert.doesNotMatch(JSON.stringify(result.authLog), /fixture-php|fixture-cf|fixture-consent/);
});

test("variants can be switched at runtime without restarting", async () => {
    const { auth, windows } = loadAuth({
        overrides: { jwtReadAttempts: 1 },
        capture: (wc, _code, session) => {
            session.observe({
                url: "https://api-shop-manager.myminifactory.com/store/customers/me",
                webContentsId: wc.id,
                requestHeaders: { "X-Publishable-Api-Key": "pk-fixture" }
            }, () => {});
            return JSON.stringify({ medusaJwt: "" });
        },
        mainWorldCapture: () => JSON.stringify({ medusaJwt: "runtime-main-jwt" })
    });
    const hardened = await auth.captureMmfSession();
    assert.equal(hardened.ok, false);
    assert.equal(hardened.failedStage, "jwt-empty");

    const switched = auth.setMmfAuthVariants({ mainWorldJwt: true });
    assert.equal(switched.variants.mainWorldJwt, true);
    const result = await auth.captureMmfSession();
    assert.equal(result.ok, true);
    assert.equal(result.medusaJwt, "runtime-main-jwt");
    assert.equal(result.diagnosticVariants.mainWorldJwt, true);
    assert.ok(result.authLog.some((entry) => entry.reason === "isolated-world-empty"));
    assert.ok(result.authLog.some((entry) => entry.reason === "main-world-present"));
});

test("baselineSequence variant enables every baseline behavior", async () => {
    const { auth, windows, browserSession } = loadAuth({
        overrides: { jwtReadAttempts: 1, baselineSequence: true },
        capture: () => JSON.stringify({ medusaJwt: "" }),
        mainWorldCapture: () => JSON.stringify({ medusaJwt: "baseline-fixture-jwt" })
    });
    await auth.openMmfLoginWindow("", { forceLogin: true });
    browserSession.observe({
        url: "https://api-shop-manager.myminifactory.com/store/customers/me",
        webContentsId: 999,
        requestHeaders: { "X-Publishable-Api-Key": "global-fixture" }
    }, () => {});
    let prevented = false;
    windows[0].webContents.emit("will-navigate", { url: "https://example.invalid/", preventDefault: () => { prevented = true; } });
    assert.equal(prevented, false);
    const result = await auth.captureMmfSession();
    assert.equal(result.ok, true);
    assert.equal(result.medusaJwt, "baseline-fixture-jwt");
    assert.equal(result.medusaPublishableKey, "global-fixture");
    assert.equal(result.diagnosticVariants.baselineSequence, true);
    assert.ok(result.authLog.some((entry) => entry.reason === "captured-global"));
});

test("reopening uses a verified account profile or falls back to the approved homepage", async () => {
    const { auth } = loadAuth();
    const profile = await auth.openMmfLoginWindow({ id: "42", username: "fixture-user_1" });
    assert.equal(profile.url, "https://www.myminifactory.com/users/fixture-user_1");
    for (const account of ["legacy-name", { username: "unverified" }, { id: "42", username: "../other" }]) {
        const fallback = await auth.openMmfLoginWindow(account);
        assert.equal(fallback.url, "https://www.myminifactory.com/");
    }
});

test("logout destroys auth windows and reports each current and legacy browser store", async () => {
    const { auth, windows, partitions } = loadAuth({ legacyCacheFailure: true });
    await auth.openMmfLoginWindow(null, { forceLogin: true });
    const result = await auth.clearMmfBrowserSession();
    assert.equal(windows[0].closed, true);
    assert.ok(partitions.includes("persist:mmf-auth"));
    assert.equal(result.ok, false);
    assert.equal(result.browser.storage, true);
    assert.equal(result.browser.cache, true);
    assert.equal(result.legacyBrowser.storage, true);
    assert.equal(result.legacyBrowser.cache, false);
});

test("logout invalidates a capture which was already evaluating the login page", async () => {
    let finish;
    let entered;
    const inPage = new Promise((resolve) => { entered = resolve; });
    const { auth } = loadAuth({ capture: () => {
        entered();
        return new Promise((resolve) => { finish = resolve; });
    } });
    await auth.openMmfLoginWindow(null, { forceLogin: true });
    const running = auth.captureMmfSession();
    await inPage;
    await auth.clearMmfBrowserSession();
    finish(JSON.stringify({ medusaJwt: "old-fixture" }));
    const result = await running;
    assert.equal(result.ok, false);
    assert.equal(result.medusaJwt, undefined);
});
