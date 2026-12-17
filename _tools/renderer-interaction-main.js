// Real Electron renderer interaction regression main process.
//
// Loads the PRODUCTION gui/index.html with the PRODUCTION sandboxed preload
// (contextIsolation on, sandbox on, nodeIntegration OFF — the exact shipped
// renderer security model) and drives the real UI through:
//
//   1. creator browsing (creator index retrieval -> rendered options),
//   2. creator selection (option click -> scope label update),
//   3. model loading (Load Models click -> model list populated,
//      button restored from "Loading..." to "Load Creator Models"),
//   4. repeated creator switching (switch -> load again),
//   5. failed retrieval (button state restored, failure status shown).
//
// All desktopApi IPC channels are served by in-main fixtures, so the
// renderer exercises its real code paths without Node integration and
// without network access. The alpha.30 defect class (a CommonJS require in
// the sandboxed renderer killing the loading-state controller) is exactly
// what this gate catches: it fails on any renderer exception, any missing
// module exposure, and any stuck "Loading..." state.
"use strict";

const { app, BrowserWindow, ipcMain } = require("electron");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const reportPath = process.env.MMF_RENDERER_INTERACTION_REPORT || "";
const repoRoot = path.resolve(__dirname, "..");
const guiDir = path.join(repoRoot, "gui");
const preloadPath = path.join(repoRoot, "electron", "preload.js");

const report = {
    ready: false,
    driver: null,
    steps: {},
    rendererError: null,
    uncaughtException: null,
    consoleErrors: []
};

function writeReport() {
    if (!reportPath) return;
    try {
        fs.mkdirSync(path.dirname(reportPath), { recursive: true });
        fs.writeFileSync(reportPath, JSON.stringify(report, null, 2));
    } catch (_error) { /* best effort */ }
}

process.on("uncaughtException", (error) => {
    report.uncaughtException = String((error && error.message) || error);
    writeReport();
    app.exit(1);
});

const fixtureCreators = [
    { creatorId: "77", name: "Fixture Creator", username: "fixturecreator", modelCount: 2 },
    { creatorId: "88", name: "Second Creator", username: "secondcreator", modelCount: 5 }
];

const fixtureModels = {
    "77": [
        { id: 9001, name: "Fixture Model One", creator: { id: 77, name: "Fixture Creator" }, files: { items: [] } },
        { id: 9002, name: "Fixture Model Two", creator: { id: 77, name: "Fixture Creator" }, files: { items: [] } },
        { id: 9003, name: "Fixture Model Three", creator: { id: 77, name: "Fixture Creator" }, files: { items: [] } }
    ],
    "88": [
        { id: 9101, name: "Other Creator Model", creator: { id: 88, name: "Second Creator" }, files: { items: [] } }
    ]
};

let resolveOwnModelIdsBehaviour = "success"; // "success" | "failure"

function registerFixtures() {
    const handle = (channel, fn) => {
        try { ipcMain.removeHandler(channel); } catch (_error) { /* not registered yet */ }
        ipcMain.handle(channel, fn);
    };

    handle("desktop:load-settings", async () => ({
        ok: true,
        settings: { downloadRoot: path.join(os.tmpdir(), "mmf-renderer-interaction-workspace") }
    }));
    handle("desktop:save-settings", async () => ({ ok: true }));
    handle("desktop:get-runtime-info", async () => ({
        ok: true,
        platform: process.platform,
        appVersion: app.getVersion(),
        stlFilesPath: "",
        downloadsPath: ""
    }));
    handle("desktop:browse-creators", async () => ({
        ok: true,
        complete: true,
        creators: fixtureCreators,
        sourcesUsed: ["fixture"]
    }));
    handle("desktop:resolve-own-model-ids", async (_event, payload) => {
        if (resolveOwnModelIdsBehaviour === "failure") {
            return { ok: false, message: "fixture retrieval failure" };
        }
        const creatorId = String(payload && payload.creatorIdFilter || "");
        return {
            ok: true,
            items: fixtureModels[creatorId] || [],
            sourcesUsed: ["fixture"],
            mmfId: creatorId
        };
    });
    handle("desktop:scan-downloaded-ids", async () => ({ ok: true, ids: [], legacyIds: [] }));
    handle("desktop:record-downloaded-ids", async () => ({ ok: true }));
    handle("desktop:clear-catalog-cache", async () => ({ ok: true }));
    handle("desktop:check-workspace", async () => ({ ok: true, ready: true, state: "ready" }));
    handle("desktop:normalize-native-path", async (_event, value) => ({ ok: true, normalized: value }));
    handle("desktop:list-model-json-files", async () => ({ ok: true, files: [] }));
    handle("desktop:read-model-json-file", async () => ({ ok: true, content: "{}" }));
    handle("desktop:next-batch-folder", async () => ({ ok: true, folder: "" }));
    handle("desktop:check-dependencies", async () => ({
        ok: true,
        summary: { python: true, jq: true, zip: true, unzip: true, curl: true },
        missing: []
    }));
    handle("desktop:get-category-taxonomy", async () => ({ ok: true, categories: [] }));
    handle("desktop:validate-mmf-session", async () => ({
        ok: true,
        authenticated: true,
        credentialStatus: { revision: 0, present: true }
    }));
    handle("desktop:show-confirm-dialog", async () => true);
    handle("desktop:show-alert-dialog", async () => ({ ok: true }));
    handle("desktop:open-path", async () => ({ ok: true }));
    handle("desktop:pick-directory", async () => ({ ok: true, canceled: true }));
}

// One interaction step, executed in the real renderer via executeJavaScript.
function browseSelectAndLoad() {
    return mainWindow.webContents.executeJavaScript(`
        (async () => {
            const out = {};
            const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
            const waitFor = async (check, timeout = 8000) => {
                const deadline = Date.now() + timeout;
                while (Date.now() < deadline) {
                    const value = check();
                    if (value) return value;
                    await sleep(50);
                }
                return null;
            };
            const button = document.getElementById("autoLoadMyIdsBtn");
            const status = () => (document.getElementById("statusMessage") || {}).textContent || "";

            out.sandboxIntact = (typeof require === "undefined");
            out.loadButtonStateExposed = Boolean(window.MmfLoadButtonState && window.MmfLoadButtonState.LoadButtonController);
            out.creatorSelectionExposed = Boolean(window.MmfCreatorSelection);
            if (!out.sandboxIntact) throw new Error("renderer has Node integration (require is defined)");
            if (!out.loadButtonStateExposed) throw new Error("window.MmfLoadButtonState is not exposed before app.js runs");

            // 1. Creator browsing: the real retrieval renders real options.
            document.getElementById("refreshCreatorsBtn").click();
            const options = await waitFor(() => {
                const rows = document.querySelectorAll("#creatorOptionsList .creator-option");
                return rows.length >= 2 ? rows : null;
            });
            if (!options) throw new Error("creator options were never rendered: " + status());
            out.creatorOptionCount = options.length;

            // 2. Creator selection.
            const row77 = Array.from(options).find((row) => row.dataset.creatorId === "77");
            if (!row77) throw new Error("creator option 77 not rendered");
            row77.click();
            const selectedLabel = await waitFor(() => button.textContent === "Load Creator Models" ? button.textContent : null);
            if (!selectedLabel) throw new Error("scope label did not update to Load Creator Models after selection");
            out.labelAfterSelection = button.textContent;
            out.filterAfterSelection = document.getElementById("creatorIdFilterInput").value;

            // 3. Model loading in creator mode.
            const creatorMode = Array.from(document.querySelectorAll('input[name="catalogLoadMode"]')).find((input) => input.value === "creator");
            creatorMode.click();
            button.click();
            out.loadingObserved = Boolean(await waitFor(() => button.textContent === "Loading..." && button.disabled));
            const restored = await waitFor(() => button.textContent === "Load Creator Models" && !button.disabled ? button : null, 10000);
            if (!restored) throw new Error("button stuck in loading state after retrieval; status=" + status());
            out.labelAfterLoad = button.textContent;
            out.statusAfterLoad = status();
            await waitFor(() => document.querySelectorAll("#modelIdList li, #modelIdList .model-entry").length > 0 || status().includes("Loaded 3 IDs"));
            out.modelRowsAfterLoad = document.getElementById("modelIdList").children.length;

            // 4. Switching creators must not retain the previous loading state.
            const row88 = Array.from(document.querySelectorAll("#creatorOptionsList .creator-option"))
                .find((row) => row.dataset.creatorId === "88");
            if (!row88) throw new Error("creator option 88 not rendered");
            row88.click();
            const switched = await waitFor(() => button.textContent === "Load Creator Models" && !button.disabled ? button : null);
            if (!switched) throw new Error("button retained the loading state across a creator switch");
            out.filterAfterSwitch = document.getElementById("creatorIdFilterInput").value;
            button.click();
            // The second retrieval starts asynchronously (a confirmation round
            // trip precedes it, since the model list is already populated), so
            // wait for the RETRIEVAL RESULT before reading the status.
            const secondLoaded = await waitFor(() => status().includes("Loaded 1 ID") ? status() : null, 12000);
            if (!secondLoaded) throw new Error("second retrieval never reported its result; status=" + status());
            out.statusAfterSecondLoad = status();
            const restoredAgain = await waitFor(() => button.textContent === "Load Creator Models" && !button.disabled ? button : null, 10000);
            if (!restoredAgain) throw new Error("button stuck in loading state after the second retrieval; status=" + status());
            out.modelRowsAfterSwitch = document.getElementById("modelIdList").children.length;
            return out;
        })()
    `);
}

function failedRetrievalRestoresButton() {
    return mainWindow.webContents.executeJavaScript(`
        (async () => {
            const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
            const waitFor = async (check, timeout = 8000) => {
                const deadline = Date.now() + timeout;
                while (Date.now() < deadline) {
                    const value = check();
                    if (value) return value;
                    await sleep(50);
                }
                return null;
            };
            const button = document.getElementById("autoLoadMyIdsBtn");
            const status = () => (document.getElementById("statusMessage") || {}).textContent || "";
            button.click();
            // The failure retrieval also starts asynchronously (confirmation
            // round trip first); wait for the FAILURE REPORT itself.
            const failureReported = await waitFor(() => status().includes("fixture retrieval failure") ? status() : null, 12000);
            if (!failureReported) throw new Error("failed retrieval never reported its result; status=" + status());
            const restored = await waitFor(() => button.textContent !== "Loading..." && !button.disabled ? button : null, 10000);
            if (!restored) throw new Error("button stuck in loading state after a failed retrieval; status=" + status());
            return {
                labelAfterFailure: button.textContent,
                statusAfterFailure: status()
            };
        })()
    `);
}

let mainWindow = null;

app.whenReady().then(async () => {
    try {
        registerFixtures();
        mainWindow = new BrowserWindow({
            width: 1400,
            height: 1000,
            show: false,
            webPreferences: {
                preload: preloadPath,
                contextIsolation: true,
                sandbox: true,
                nodeIntegration: false
            }
        });
        mainWindow.webContents.on("console-message", (_event, level, message) => {
            if (level >= 3 && report.consoleErrors.length < 20) {
                report.consoleErrors.push(String(message).slice(0, 300));
            }
        });
        mainWindow.webContents.on("did-fail-load", (_event, code, description) => {
            report.rendererError = `did-fail-load ${code} ${description}`;
            writeReport();
            app.exit(1);
        });
        await mainWindow.loadFile(path.join(guiDir, "index.html"));
        // Let the boot chain (settings, session check, dependency check) finish.
        await new Promise((resolve) => setTimeout(resolve, 1500));

        report.steps.interaction = await browseSelectAndLoad();

        resolveOwnModelIdsBehaviour = "failure";
        report.steps.failure = await failedRetrievalRestoresButton();
        resolveOwnModelIdsBehaviour = "success";

        report.ready = true;
        writeReport();
        app.exit(0);
    } catch (error) {
        report.driver = String((error && error.message) || error);
        writeReport();
        app.exit(1);
    }
});
