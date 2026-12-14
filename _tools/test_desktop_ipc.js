const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const { readFileSync } = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const { createDesktopIpcRegistrar, protectDesktopNavigation } = require("../electron/desktop-ipc");

test("all preload invokes use protected handlers and reject other frames or documents before side effects", () => {
    const source = (name) => readFileSync(path.join(__dirname, "../electron", name), "utf8");
    const channels = [...source("preload.js").matchAll(/ipcRenderer\.invoke\("(desktop:[^"]+)"/g)].map((match) => match[1]);
    const mainSource = source("main.js");
    const registrations = [...mainSource.matchAll(/handleDesktopIpc\("(desktop:[^"]+)"/g)].map((match) => match[1]);
    assert.ok(channels.length > 0);
    assert.deepEqual(registrations.sort(), channels.sort());
    assert.doesNotMatch(mainSource, /ipcMain\.(?:handle|on)\(/);

    const page = "file:///fixture/gui/index.html";
    const external = "https://example.invalid/";
    const frame = { processId: 20, routingId: 5, url: page };
    const contents = { isDestroyed: () => false, mainFrame: frame };
    const window = { isDestroyed: () => false, webContents: contents };
    let activeWindow = window;
    let handler;
    const register = createDesktopIpcRegistrar({
        handle: (_channel, callback) => { handler = callback; }
    }, () => activeWindow, page);

    for (const channel of channels) {
        let called = 0;
        register(channel, (_, input) => {
            called++;
            return input;
        });
        const valid = { sender: contents, senderFrame: frame };
        assert.equal(handler(valid, "fixture-response"), "fixture-response");
        for (const denied of [
            { ...valid, sender: {} },
            { ...valid, senderFrame: null },
            { ...valid, senderFrame: { ...frame, routingId: 6 } },
            { ...valid, senderFrame: { ...frame, processId: 21 } },
            { ...valid, senderFrame: { ...frame, url: external } },
            { ...valid, senderFrame: { ...frame, url: page + "?unexpected" } }
        ]) {
            assert.throws(() => handler(denied), /Untrusted desktop IPC sender/);
        }
        activeWindow = null;
        assert.throws(() => handler(valid), /Untrusted desktop IPC sender/);
        activeWindow = window;
        contents.mainFrame = { ...frame, url: external };
        assert.throws(() => handler(valid), /Untrusted desktop IPC sender/);
        contents.mainFrame = frame;
        assert.equal(called, 1);
    }
});

test("desktop window denies renderer navigation, redirects and popups", () => {
    const contents = new EventEmitter();
    let popup;
    contents.setWindowOpenHandler = (handler) => { popup = handler; };
    protectDesktopNavigation(contents);

    for (const name of ["will-navigate", "will-frame-navigate", "will-redirect"]) {
        let prevented = false;
        contents.emit(name, { preventDefault: () => { prevented = true; } });
        assert.equal(prevented, true);
    }
    assert.deepEqual(popup({ url: "https://example.invalid/" }), { action: "deny" });
});
