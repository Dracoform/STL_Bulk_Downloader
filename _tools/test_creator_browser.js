const assert = require("node:assert/strict");
const test = require("node:test");
const {
    resolveCreatorIndex,
    extractCreatorIndex,
    createCatalogCache
} = require("../electron/mmf-catalog");
const { CUSTOMER_PROFILE_URL } = require("../electron/mmf-request-policy");
const {
    filterCreatorsByQuery,
    findCreatorById
} = require("../gui/creator-selection");

// ---------------------------------------------------------------------------
// extractCreatorIndex: extraction, deduplication, sorting, counts

test("creator extraction deduplicates by creator ID and counts owned models", () => {
    const index = extractCreatorIndex([
        { id: "1", name: "Model A", creatorId: "101", creatorName: "Zeta Forge", creatorUsername: "zeta" },
        { id: "2", name: "Model B", creatorId: "101", creatorName: "", creatorUsername: "zeta" },
        { id: "3", name: "Model C", creatorId: "202", creatorName: "Alpha Works", creatorUsername: "alpha" },
        { id: "4", name: "Model D", creatorId: "202", creatorName: "Alpha Works", creatorUsername: "alpha" },
        { id: "5", name: "Model E", creatorId: "202", creatorName: "Alpha Works", creatorUsername: "alpha" }
    ]);
    assert.deepEqual(index.map((creator) => creator.creatorId), ["202", "101"]);
    assert.deepEqual(index.map((creator) => creator.name), ["Alpha Works", "Zeta Forge"]);
    const byId = new Map(index.map((creator) => [creator.creatorId, creator]));
    assert.equal(byId.get("101").modelCount, 2);
    assert.equal(byId.get("202").modelCount, 3);
});

test("rows without a usable creator ID are skipped, names fall back to the username", () => {
    const index = extractCreatorIndex([
        { id: "1", name: "No creator", creatorId: "", creatorName: "Ghost" },
        { id: "2", name: "Null creator", creatorId: null },
        { id: "3", name: "Unnamed", creatorId: "303", creatorName: "", creatorUsername: "username3" },
        "garbage",
        null
    ]);
    assert.equal(index.length, 1);
    assert.equal(index[0].creatorId, "303");
    assert.equal(index[0].name, "username3");
    assert.equal(index[0].modelCount, 1);
});

test("sorting is alphabetical and case-insensitive, ties resolved by numeric creator ID", () => {
    const index = extractCreatorIndex([
        { id: "1", creatorId: "9", creatorName: "beta" },
        { id: "2", creatorId: "8", creatorName: "Alpha" },
        { id: "3", creatorId: "7", creatorName: "ALPHA" },
        { id: "4", creatorId: "6", creatorName: "Gamma" }
    ]);
    assert.deepEqual(index.map((creator) => creator.creatorId), ["7", "8", "9", "6"]);
});

// ---------------------------------------------------------------------------
// resolveCreatorIndex: reuse of the authenticated catalog retrieval

function previews(count, creatorId, offset = 0) {
    return Array.from({ length: count }, (_, index) => ({
        id: offset + index,
        creatorId,
        creatorName: creatorId === 101 ? "Zeta Forge" : "Alpha Works",
        creatorUsername: creatorId === 101 ? "zeta" : "alpha"
    }));
}

function makeLibrarySession(pages) {
    const calls = [];
    return {
        calls,
        requestJson: async (url) => {
            if (url === CUSTOMER_PROFILE_URL) {
                calls.push("profile");
                return { statusCode: 200, json: { customer: { metadata: { mmf_id: 42 } } } };
            }
            calls.push("previews");
            // Serve pages cyclically so repeated browsing (refresh, new
            // sessions) never runs out of fixture responses.
            return pages[(calls.filter((call) => call === "previews").length - 1) % pages.length];
        }
    };
}

async function browseCreators(session, overrides = {}) {
    return resolveCreatorIndex({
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

test("the creator index is built from the existing authenticated library retrieval", async () => {
    const session = makeLibrarySession([
        { statusCode: 200, json: { page: 1, perPage: 50, total: 4, items: [...previews(2, 101, 1000), ...previews(2, 202, 2000)] } }
    ]);
    const result = await browseCreators(session);
    assert.equal(result.ok, true);
    assert.equal(result.complete, true);
    assert.equal(result.mmfId, "42");
    assert.equal(result.creators.length, 2);
    assert.deepEqual(result.creators.map((creator) => creator.name), ["Alpha Works", "Zeta Forge"]);
    const alpha = result.creators.find((creator) => creator.name === "Alpha Works");
    assert.equal(alpha.modelCount, 2);
    assert.equal(session.calls.filter((call) => call === "previews").length, 1);
});

test("an index built from an unpaginated or failing feed is reported as incomplete", async () => {
    const unpaginated = makeLibrarySession([
        { statusCode: 200, json: { items: previews(3, 101) } }
    ]);
    const partial = await browseCreators(unpaginated);
    assert.equal(partial.ok, true);
    assert.equal(partial.complete, false, "an unpaged feed cannot prove completeness");
    assert.ok(partial.warnings.length > 0);
    assert.equal(partial.creators.length, 1);

    const failed = makeLibrarySession([
        { statusCode: 500, json: {} }
    ]);
    const error = await browseCreators(failed);
    assert.equal(error.ok, false, "a failed retrieval must not be presented as an index");
});

// ---------------------------------------------------------------------------
// Session-scoped index cache: session isolation, refresh, no repeated fetches

test("the creator index is cached per session: switching creators never refetches it, a new session does", async () => {
    const session = makeLibrarySession([
        { statusCode: 200, json: { page: 1, perPage: 50, total: 2, items: previews(2, 101) } },
        { statusCode: 200, json: { page: 1, perPage: 50, total: 2, items: previews(2, 202) } }
    ]);
    const cache = createCatalogCache();
    const browse = async (revision, refresh = false) => {
        const key = cache.key({
            sessionRevision: revision,
            catalogLoadMode: "creators",
            creatorIdFilter: refresh ? `refresh-${Date.now()}` : ""
        });
        if (!refresh) {
            const cached = cache.get(key);
            if (cached) return { ...cached, cached: true };
        }
        const result = await browseCreators(session);
        if (result.ok) cache.set(key, result);
        return result;
    };

    const first = await browse(1);
    assert.equal(first.ok, true);
    const callsAfterFirst = session.calls.length;

    // Re-opening the browser within the same session: no network at all.
    const again = await browse(1);
    assert.equal(again.cached, true);
    assert.equal(session.calls.length, callsAfterFirst);

    // Switching creators does not refetch the INDEX (creator model loads use
    // the per-creator model cache, covered in test_creator_switching.js).
    const still = await browse(1);
    assert.equal(session.calls.length, callsAfterFirst);

    // Explicit Refresh Creators bypasses the cache.
    const refreshed = await browse(1, true);
    assert.equal(refreshed.cached, undefined);
    assert.ok(session.calls.length > callsAfterFirst);

    // A new authenticated session (new revision) never serves the old index.
    const nextSession = await browse(2);
    assert.equal(nextSession.cached, undefined);
    assert.ok(session.calls.length > 0);
});

// ---------------------------------------------------------------------------
// Renderer selection helpers: search and selection

test("creator search is case-insensitive and partial over name, username and ID", () => {
    const creators = extractCreatorIndex([
        { id: "1", creatorId: "101", creatorName: "Northern Miniatures", creatorUsername: "north" },
        { id: "2", creatorId: "202", creatorName: "Alpha Works", creatorUsername: "alphaworks" },
        { id: "3", creatorId: "303", creatorName: "Cave Troll", creatorUsername: "troll" }
    ]);
    assert.deepEqual(filterCreatorsByQuery(creators, "NOR").map((c) => c.creatorId), ["101"]);
    assert.deepEqual(filterCreatorsByQuery(creators, "works").map((c) => c.creatorId), ["202"]);
    assert.deepEqual(filterCreatorsByQuery(creators, "303").map((c) => c.creatorId), ["303"]);
    assert.equal(filterCreatorsByQuery(creators, "").length, 3);
    assert.equal(filterCreatorsByQuery(creators, "zzz").length, 0);
    assert.deepEqual(filterCreatorsByQuery(creators, "  troll  ").map((c) => c.creatorId), ["303"]);
});

test("a persisted selection resolves by ID against the loaded index", () => {
    const creators = extractCreatorIndex([
        { id: "1", creatorId: "101", creatorName: "Northern Miniatures", creatorUsername: "north" }
    ]);
    const found = findCreatorById(creators, "101");
    assert.equal(found.name, "Northern Miniatures");
    assert.equal(findCreatorById(creators, "999"), null);
    assert.equal(findCreatorById(creators, ""), null);
});

test("the creator-selection reset preserves the index (selection clears, index survives)", () => {
    const { buildCreatorSelectionReset, PRESERVED } = require("../gui/creator-selection");
    const reset = buildCreatorSelectionReset({
        batchProgress: { completedIds: [1, 2], lastStatus: "completed" },
        creatorIdFilter: "101"
    });
    assert.equal(reset.fields.creatorIdFilter, "");
    // The index is not among the cleared fields and is explicitly preserved.
    assert.ok(!reset.clearedFields.includes("creatorIndex"));
    assert.ok(reset.preserved.includes("authenticatedSession"));
    for (const preserved of PRESERVED) {
        assert.ok(reset.preserved.includes(preserved));
    }
});
