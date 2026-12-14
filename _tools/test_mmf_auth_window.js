const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const { readFileSync } = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");

function loadAuth({ capture, onLoad, cookies, legacyCacheFailure = false } = {}) {
    const windows = [];
    const partitions = [];
    const browserSession = {
        webRequest: { onBeforeSendHeaders(_filter, handler) { browserSession.observe = handler; } },
        cookies: {
            get: async (filter) => {
                assert.equal(filter.url, "https://www.myminifactory.com/");
                assert.equal(filter.secure, true);
                return cookies ?? [
                { name: "PHPSESSID", value: "fixture-php", domain: "www.myminifactory.com", path: "/", secure: true },
                { name: "cf_clearance", value: "fixture-cf", domain: "www.myminifactory.com", path: "/", secure: true }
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
                executeJavaScriptInIsolatedWorld: async (_world, [{ code }]) => capture
                    ? capture(this, code) : JSON.stringify({ medusaJwt: "fixture-jwt", username: "fixture-user" })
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
    }, module, URL, setTimeout, clearTimeout }, { filename });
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
    assert.equal((await fallback.auth.captureMmfSession()).medusaJwt, "fixture-jwt");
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
    const { auth } = loadAuth({ cookies: good });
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
