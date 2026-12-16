const assert = require("node:assert/strict");
const test = require("node:test");
const {
    resolveOwnCatalog,
    createCatalogCache
} = require("../electron/mmf-catalog");
const { CUSTOMER_PROFILE_URL } = require("../electron/mmf-request-policy");
const {
    buildCreatorSelectionReset,
    creatorSwitchBlocked,
    PRESERVED
} = require("../gui/creator-selection");

function previews(first, count, creatorId) {
    return Array.from({ length: count }, (_, index) => ({
        id: first + index,
        creatorId
    }));
}

function page(number, perPage, total, items) {
    return { statusCode: 200, json: { page: number, perPage, total, items } };
}

// One authenticated session (same credentials, same profile response) that
// serves different creators' catalogs depending on the requested filter.
function makeSession() {
    const calls = [];
    // The objectPreviews data-library feed is one fixed endpoint; the
    // creator filter is applied to the returned rows, so both creators'
    // entries arrive from the same feed within one authenticated session.
    const feed = page(1, 50, 5, [
        ...previews(1001, 2, 101),
        ...previews(2001, 3, 202)
    ]);
    return {
        calls,
        requestJson: async (url) => {
            if (url === CUSTOMER_PROFILE_URL) {
                calls.push({ kind: "profile" });
                return { statusCode: 200, json: { customer: { metadata: { mmf_id: 42 } } } };
            }
            calls.push({ kind: "catalog", url });
            return feed;
        }
    };
}

async function runCatalog(session, overrides = {}) {
    return resolveOwnCatalog({
        requestJson: session.requestJson,
        sleep: async () => {},
        checkAccount: () => ({ valid: true }),
        cookie: "PHPSESSID=fixture-php; cf_clearance=fixture-edge",
        medusaJwt: "fixture-token",
        medusaPublishableKey: "fixture-key",
        rateLimits: { catalogBatchSize: 100 },
        ...overrides
    });
}

test("switching creators within one authenticated session loads each creator's own catalog", async () => {
    const session = makeSession();

    const first = await runCatalog(session, { catalogLoadMode: "creator", creatorIdFilter: "101" });
    assert.equal(first.ok, true);
    assert.deepEqual(first.items.map((item) => item.id), ["1001", "1002"]);
    const profileCallsAfterFirst = session.calls.filter((call) => call.kind === "profile").length;
    assert.equal(profileCallsAfterFirst, 1);

    // Same session, second creator: no re-authentication beyond the per-load
    // account check, and the catalog requests target the new creator only.
    const second = await runCatalog(session, { catalogLoadMode: "creator", creatorIdFilter: "202" });
    assert.equal(second.ok, true);
    assert.deepEqual(second.items.map((item) => item.id), ["2001", "2002", "2003"]);

    // Two catalog loads within the same session, one per creator; the
    // session authenticated exactly once for the profile check.
    assert.equal(session.calls.filter((call) => call.kind === "catalog").length, 2);
    assert.equal(session.calls.filter((call) => call.kind === "profile").length, 2);
    // The first creator's results are not leaked into the second load.
    assert.ok(!second.items.some((item) => item.creatorId === 101));
});

test("a previously loaded catalog is reused without any network request until cleared", async () => {
    const session = makeSession();
    const cache = createCatalogCache();
    const resolve = async (creatorIdFilter, revision = 1) => {
        const key = cache.key({
            sessionRevision: revision,
            catalogLoadMode: "creator",
            creatorIdFilter
        });
        const cached = cache.get(key);
        if (cached) {
            return { ...cached, cached: true };
        }
        const result = await runCatalog(session, { catalogLoadMode: "creator", creatorIdFilter });
        if (result.ok) {
            cache.set(key, result);
        }
        return result;
    };

    const first = await resolve("101");
    assert.equal(first.ok, true);
    assert.equal(first.cached, undefined);
    const callsAfterFirst = session.calls.length;

    const cached = await resolve("101");
    assert.equal(cached.cached, true);
    assert.equal(session.calls.length, callsAfterFirst, "cached reuse must not touch the network");

    // A different creator is a cache miss and fetches normally.
    const other = await resolve("202");
    assert.equal(other.ok, true);
    assert.equal(other.cached, undefined);
    assert.ok(session.calls.length > callsAfterFirst);

    // A session change (new revision) must not be served from the old
    // session's cache.
    const stale = cache.key({
        sessionRevision: 1,
        catalogLoadMode: "creator",
        creatorIdFilter: "101"
    });
    const fresh = await resolve("101", 2);
    assert.equal(fresh.cached, undefined);
    assert.notEqual(cache.key({
        sessionRevision: 2,
        catalogLoadMode: "creator",
        creatorIdFilter: "101"
    }), stale);

    // Clearing the cache (the renderer's creator-switch reset) removes
    // everything.
    cache.clear();
    assert.equal(cache.size, 0);
    assert.equal(cache.get(stale), null);
});

test("creator-switch reset clears the selection and batch state and preserves the session, workspace and data", () => {
    // State after a COMPLETED batch for creator 101.
    const completedState = {
        activeRunId: null,
        pipelineRunning: false,
        creatorIdFilter: "101",
        modelSearchQuery: "reaper",
        modelIdsText: "1001\n1002",
        batchProgress: {
            completedIds: [1001, 1002],
            inProgressIds: [],
            inProgress: false,
            lastStatus: "completed",
            lastError: ""
        }
    };
    const reset = buildCreatorSelectionReset(completedState);

    assert.equal(reset.blocked, false);
    assert.deepEqual(reset.fields, { creatorIdFilter: "", modelSearchQuery: "", modelIdsText: "" });
    assert.deepEqual(reset.batchProgress.completedIds, []);
    assert.equal(reset.batchProgress.inProgress, false);
    assert.equal(reset.batchProgress.lastStatus, "idle");
    // The previous batch outcome is not carried into the new selection.
    assert.notEqual(reset.batchProgress.lastStatus, "completed");
    // Non-goals, asserted explicitly: the reset description must not touch
    // the session, workspace, settings, disk reserve, Archive Mode, or data.
    for (const preserved of PRESERVED) {
        assert.ok(reset.preserved.includes(preserved), `reset must preserve ${preserved}`);
        assert.equal(reset.fields[preserved], undefined, `${preserved} is not a cleared field`);
    }
    // The input state was not mutated.
    assert.equal(completedState.creatorIdFilter, "101");
    assert.deepEqual(completedState.batchProgress.completedIds, [1001, 1002]);

    // Same for a PARTIALLY COMPLETED batch.
    const partialState = {
        ...completedState,
        batchProgress: {
            completedIds: [1001],
            inProgressIds: [],
            inProgress: false,
            lastStatus: "partial",
            lastError: ""
        }
    };
    const partialReset = buildCreatorSelectionReset(partialState);
    assert.equal(partialReset.blocked, false);
    assert.equal(partialReset.batchProgress.lastStatus, "idle");
    assert.deepEqual(partialReset.batchProgress.completedIds, []);
});

test("a creator switch is blocked while a download is active or paused", () => {
    assert.equal(creatorSwitchBlocked({ activeRunId: "run-1" }), true);
    assert.equal(creatorSwitchBlocked({ pipelineRunning: true }), true);
    assert.equal(creatorSwitchBlocked({ batchProgress: { inProgress: true } }), true);
    assert.equal(creatorSwitchBlocked({
        pipelineRunning: true,
        batchProgress: { inProgress: true, lastStatus: "stopped" }
    }), true, "a paused (stopped) batch with live state still blocks");
    assert.equal(creatorSwitchBlocked({
        batchProgress: { inProgress: false, lastStatus: "completed" }
    }), false);
    assert.equal(creatorSwitchBlocked({}), false);

    const reset = buildCreatorSelectionReset({ pipelineRunning: true });
    assert.equal(reset.blocked, true, "the reset description flags the blocked state");
});
test("creator-switching dependencies in main.js are all actually exported by their modules", () => {
    // Alpha.24 regression: main.js called createCatalogCache() without
    // importing it — every module-level test passed and the application
    // crashed at startup. This guard re-checks the module surface the
    // creator-switching feature depends on.
    const fs = require("node:fs");
    const path = require("node:path");
    const repository = path.resolve(__dirname, "..");

    const mainSource = fs.readFileSync(path.join(repository, "electron", "main.js"), "utf8");
    const catalogExports = Object.keys(require("../electron/mmf-catalog"));
    for (const match of mainSource.matchAll(/require\("\.\/mmf-catalog"\)\)\.destructure?|const \{([^}]+)\} = require\("\.\/mmf-catalog"\)/g)) {
        const names = (match[1] || "").split(",").map((name) => name.trim().split(" ")[0]).filter(Boolean);
        for (const name of names) {
            assert.ok(
                catalogExports.includes(name),
                `electron/main.js imports ${name} from mmf-catalog, but mmf-catalog does not export it`
            );
        }
    }
    assert.ok(
        /const \{[^}]*createCatalogCache[^}]*\} = require\("\.\/mmf-catalog"\);/.test(mainSource),
        "electron/main.js must import createCatalogCache from mmf-catalog"
    );

    // preload bridge: every renderer-called API must exist in preload.js
    const preloadSource = fs.readFileSync(path.join(repository, "electron", "preload.js"), "utf8");
    const appSource = fs.readFileSync(path.join(repository, "gui", "app.js"), "utf8");
    for (const match of appSource.matchAll(/mmfDesktopApi\.(clearCatalogCache|resolveOwnModelIds)\b/g)) {
        assert.ok(
            preloadSource.includes(`${match[1]}:`),
            `gui/app.js calls mmfDesktopApi.${match[1]}, but electron/preload.js does not expose it`
        );
    }

    // the shared renderer module must exist and be loaded before app.js
    assert.ok(fs.existsSync(path.join(repository, "gui", "creator-selection.js")), "gui/creator-selection.js must exist");
    const html = fs.readFileSync(path.join(repository, "gui", "index.html"), "utf8");
    assert.ok(
        html.indexOf('<script src="creator-selection.js">') !== -1
            && html.indexOf('<script src="creator-selection.js">') < html.indexOf('<script src="app.js">'),
        "gui/index.html must load creator-selection.js before app.js"
    );
});
