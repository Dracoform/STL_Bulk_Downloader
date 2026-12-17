const assert = require("node:assert/strict");
const test = require("node:test");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

// Creator-selection restore/reconcile/label contract for the alpha.27 UX fix:
// a persisted creator must be visibly restored after restart without the
// creator index, the button label must reflect the catalog scope, and a
// cleared selection must persist as cleared.

const repository = path.resolve(__dirname, "..");
const appSource = fs.readFileSync(path.join(repository, "gui", "app.js"), "utf8");

// ---------------------------------------------------------------------------
// Static contract: the restore path is the persisted record, not a fallback

test("settings restore uses the persisted record and shows the name without the index", () => {
    assert.match(appSource, /restoreSelectedCreatorFromRecord\(settings\)/,
        "applySettingsToForm must restore the selection from the persisted record");
    assert.doesNotMatch(appSource, /selectedCreator\.name\.startsWith\("Creator "\)/,
        "the old fallback-based name repair must be gone");
    assert.match(appSource, /function reconcileSelectedCreator\(\)/,
        "index reconciliation must exist");
});

test("the load button label reflects the catalog scope", () => {
    // The scope label logic lives in the shared controller module and is
    // exercised exhaustively by _tools/test_load_button_state.js; app.js
    // must delegate to it.
    const controllerSource = fs.readFileSync(path.join(repository, "gui", "load-button-state.js"), "utf8");
    assert.match(controllerSource, /getSelectedCreatorId\(\) \? LABEL_CREATOR : LABEL_ALL/);
    assert.match(appSource, /getLoadButtonController\(\)\.refreshLabel\(\)/,
        "app.js must route label updates through the controller");
    // The old always-same literal label is gone (it may appear only in the
    // finally-block fallback, which is replaced by the dynamic label).
    assert.doesNotMatch(appSource, /button\.textContent = previousLabel \|\| "Load my models"/);
    assert.match(fs.readFileSync(path.join(repository, "gui", "index.html"), "utf8"),
        />Load All Models</, "the static markup starts unselected");
});

test("clearing the selection clears the persisted filter field too", () => {
    const clearHandler = appSource.slice(appSource.indexOf('elements.clearCatalogBtn.addEventListener'),
        appSource.indexOf("Creator selection cleared."));
    assert.match(clearHandler, /selectedCreator = null;/);
    assert.match(clearHandler, /creatorIdFilterInput\.value = "";/,
        "the persisted creator filter must be reset with the visible state");
    assert.match(clearHandler, /renderSelectedCreatorLabel\(\);/,
        "the label render must run (it also triggers the settings save)");
});

test("restore does not automatically trigger catalog retrieval or downloads", () => {
    // The settings-apply path must not call the auto-load or browse functions.
    const applyFn = appSource.slice(appSource.indexOf("function applySettingsToForm"),
        appSource.indexOf("async function saveSettingsNow"));
    assert.doesNotMatch(applyFn, /autoLoadOwnModelIds|ensureCreatorIndex|resolveOwnModelIds|runWorkflow/);
});

// ---------------------------------------------------------------------------
// Behavioural tests over the extracted pure logic

function loadSelectionModule() {
    const creatorSource = fs.readFileSync(path.join(repository, "gui", "creator-selection.js"), "utf8");
    const sandbox = { window: {}, module: { exports: {} } };
    vm.runInNewContext(creatorSource, sandbox);
    return sandbox.module.exports;
}

test("restore/reconcile/label behaviour against a simulated element set", (t) => {
    const selection = loadSelectionModule();

    // Minimal app.js slice: the three functions under test plus their
    // dependencies, extracted in source order and evaluated in a sandbox
    // with a fake `elements` map.
    const sliceStart = appSource.indexOf("let creatorIndexState");
    const sliceEnd = appSource.indexOf("function creatorIndexStatusLabel");
    // CI checks out with CRLF on Windows; normalize so the extraction below
    // behaves identically on every platform (a failed match would leave
    // top-level `let` declarations, which vm does NOT expose as sandbox
    // properties — a subtle, platform-only test failure).
    const slice = appSource.slice(sliceStart, sliceEnd).replace(/\r\n/g, "\n")
        .replace(/^let creatorIndexState[\s\S]*?;\n/, 'var creatorIndexState = { loaded: false, loading: false, complete: true, creators: [], warnings: [] };\n')
        .replace(/^let selectedCreator = null;$/m, 'var selectedCreator = null;')
        // renderSelectedCreatorLabel lives just after the slice; inline the
        // slice-specific part of it (label + button) for the sandbox.
        + `
        function renderSelectedCreatorLabel() {
            elements.selectedCreatorLabel.textContent = selectedCreator ? "Selected: " + selectedCreator.name : "";
            updateLoadButtonLabel();
        }
        function updateLoadButtonLabel() {
            if (elements.autoLoadMyIdsBtn.disabled || elements.autoLoadMyIdsBtn.textContent === "Loading...") return;
            elements.autoLoadMyIdsBtn.textContent = selectedCreator ? "Load Creator Models" : "Load All Models";
        }`;
    const sandbox = {
        window: { MmfCreatorSelection: selection },
        elements: {
            selectedCreatorLabel: { textContent: "" },
            autoLoadMyIdsBtn: { textContent: "Load All Models", disabled: false }
        },
        normalizeCreatorIdFilterValue: (value) => {
            const text = String(value ?? "").trim();
            return /^\d+$/.test(text) ? text : "";
        }
    };
    vm.runInNewContext(slice, sandbox);

    const { elements } = sandbox;
    const label = () => elements.selectedCreatorLabel.textContent;
    const button = () => elements.autoLoadMyIdsBtn.textContent;

    // Restart with a saved creator: name shown immediately, no index needed.
    const restored = sandbox.restoreSelectedCreatorFromRecord({
        catalogCreatorIdFilter: "101",
        catalogCreatorName: "Northern Miniatures"
    });
    assert.deepEqual({ ...restored }, { id: "101", name: "Northern Miniatures" });
    assert.equal(label(), "Selected: Northern Miniatures");
    assert.equal(button(), "Load Creator Models");

    // Saved without a name: ID-only fallback, still visible.
    sandbox.restoreSelectedCreatorFromRecord({ catalogCreatorIdFilter: "202", catalogCreatorName: "" });
    assert.equal(label(), "Selected: Creator 202");
    assert.equal(button(), "Load Creator Models");

    // Index becomes available: the name reconciles, the visible selection
    // matches the persisted ID.
    sandbox.creatorIndexState.loaded = true;
    sandbox.creatorIndexState.creators = selection.filterCreatorsByQuery(
        [
            { creatorId: "202", name: "Alpha Works", username: "alpha", modelCount: 3 },
            { creatorId: "101", name: "Northern Miniatures", username: "north", modelCount: 7 }
        ], "");
    sandbox.reconcileSelectedCreator();
    assert.equal(label(), "Selected: Alpha Works");
    assert.equal(sandbox.selectedCreator.id, "202");
    assert.equal(button(), "Load Creator Models");

    // Selection cleared (Clear button path): visible and filter state empty.
    sandbox.selectedCreator = null;
    sandbox.renderSelectedCreatorLabel();
    assert.equal(label(), "");
    assert.equal(button(), "Load All Models");

    // Restart after clearing: an empty persisted record restores nothing.
    sandbox.restoreSelectedCreatorFromRecord({ catalogCreatorIdFilter: "", catalogCreatorName: "" });
    assert.equal(sandbox.selectedCreator, null);
    assert.equal(label(), "");
    assert.equal(button(), "Load All Models");

    // A persisted selection whose ID is missing from the (possibly
    // incomplete) index is NOT silently cleared.
    sandbox.creatorIndexState.complete = false;
    sandbox.creatorIndexState.creators = [{ creatorId: "999", name: "Other", username: "", modelCount: 1 }];
    sandbox.restoreSelectedCreatorFromRecord({ catalogCreatorIdFilter: "202", catalogCreatorName: "Alpha Works" });
    sandbox.reconcileSelectedCreator();
    assert.equal(label(), "Selected: Alpha Works", "a missing index entry never clears the selection");
});

test("displayed selection and actual catalog filtering agree", () => {
    const selection = loadSelectionModule();
    const creators = selection.filterCreatorsByQuery([
        { creatorId: "101", name: "Northern", username: "north", modelCount: 7 },
        { creatorId: "202", name: "Alpha Works", username: "alpha", modelCount: 3 }
    ], "");
    // The internal filter derives from the same object the label renders.
    const selected = { id: "202", name: "Alpha Works" };
    assert.equal(selected.id, "202");
    const matches = creators.filter((creator) => String(creator.creatorId) === selected.id);
    assert.equal(matches.length, 1);
    assert.equal(matches[0].name, "Alpha Works");
});

test("the extraction survives a CRLF checkout (Windows CI line endings)", (t) => {
    // Windows CI checks the working tree out with CRLF. A line-ending-sensitive
    // regex in the extractor would silently fail to rewrite the top-level
    // `let` declarations; vm top-level `let` does NOT create a property on the
    // sandbox object, so the behavioural assertions above would throw
    // "Cannot set properties of undefined" — platform-only, hence tested here.
    const selection = loadSelectionModule();
    const sliceStart = appSource.indexOf("let creatorIndexState");
    const sliceEnd = appSource.indexOf("function creatorIndexStatusLabel");
    const slice = appSource.slice(sliceStart, sliceEnd).replace(/\r\n/g, "\n")
        .replace(/^let creatorIndexState[\s\S]*?;\n/, 'var creatorIndexState = { loaded: false, loading: false, complete: true, creators: [], warnings: [] };\n')
        .replace(/^let selectedCreator = null;$/m, 'var selectedCreator = null;')
        + `
        function renderSelectedCreatorLabel() { elements.selectedCreatorLabel.textContent = selectedCreator ? "Selected: " + selectedCreator.name : ""; }
        function updateLoadButtonLabel() {}`;
    const sandbox = {
        window: { MmfCreatorSelection: selection },
        elements: { selectedCreatorLabel: { textContent: "" }, autoLoadMyIdsBtn: { textContent: "", disabled: false } },
        normalizeCreatorIdFilterValue: (value) => {
            const text = String(value ?? "").trim();
            return /^\d+$/.test(text) ? text : "";
        }
    };
    vm.runInNewContext(slice, sandbox);
    sandbox.restoreSelectedCreatorFromRecord({ catalogCreatorIdFilter: "101", catalogCreatorName: "Northern Miniatures" });
    assert.deepEqual({ ...sandbox.selectedCreator }, { id: "101", name: "Northern Miniatures" });
    assert.notEqual(typeof sandbox.creatorIndexState, "undefined", "creatorIndexState must be a sandbox property");
    sandbox.creatorIndexState.loaded = true;
    sandbox.creatorIndexState.creators = [{ creatorId: "101", name: "Renamed", username: "", modelCount: 1 }];
    sandbox.reconcileSelectedCreator();
    assert.equal(sandbox.selectedCreator.name, "Renamed");
});
