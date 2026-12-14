const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const { readFileSync } = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");

function loadAuth({ capture, onLoad, cookies } = {}) {
    const windows = [];
    const partitions = [];
    const browserSession = {
        webRequest: { onBeforeSendHeaders() {} },
        cookies: {
            get: async () => cookies ?? [
                { name: "PHPSESSID", value: "fixture-php", domain: "www.myminifactory.com", path: "/", secure: true },
                { name: "cf_clearance", value: "fixture-cf", domain: "www.myminifactory.com", path: "/", secure: true }
            ]
        },
        setPermissionCheckHandler(handler) { this.check = handler; },
        setPermissionRequestHandler(handler) { this.request = handler; }
    };
    class Window extends EventEmitter {
        constructor(options) {
            super();
            this.options = options;
            this.webContents = Object.assign(new EventEmitter(), {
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
    }
    const module = { exports: {} };
    const electron = {
        BrowserWindow: Window,
        session: { fromPartition: (partition) => { partitions.push(partition); return browserSession; } }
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
