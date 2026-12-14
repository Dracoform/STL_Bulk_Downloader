const assert = require("node:assert/strict");
const test = require("node:test");
const { resolveOwnCatalog } = require("../electron/mmf-catalog");
const { CUSTOMER_PROFILE_URL } = require("../electron/mmf-request-policy");

function previews(first, count) {
    return Array.from({ length: count }, (_, index) => ({ id: first + index, creatorId: 42 }));
}

function page(number, perPage, total, items) {
    return { statusCode: 200, json: { page: number, perPage, total, items } };
}

async function retrieve(pages, overrides = {}) {
    const calls = [];
    const result = await resolveOwnCatalog({
        async requestJson(url) {
            if (url === CUSTOMER_PROFILE_URL) {
                return { statusCode: 200, json: { customer: { metadata: { mmf_id: 42 } } } };
            }
            calls.push(new URL(url).search);
            const response = pages[calls.length - 1];
            assert.ok(response, "Unexpected catalog request");
            return response;
        },
        sleep: async () => {},
        cookie: "PHPSESSID=fixture-php; cf_clearance=fixture-edge",
        medusaJwt: "fixture-token",
        medusaPublishableKey: "fixture-key",
        rateLimits: { catalogBatchSize: 100 },
        ...overrides
    });
    return { result, calls };
}

test("catalog pagination retains the server page size through the last short page", async () => {
    const { result, calls } = await retrieve([
        page(1, 50, 120, previews(1, 50)),
        page(2, 50, 120, previews(51, 50)),
        page(3, 50, 120, previews(101, 20))
    ]);
    assert.deepEqual(calls, ["", "?page=2&perPage=50", "?page=3&perPage=50"]);
    assert.equal(result.ok, true);
    assert.deepEqual(result.ids, previews(1, 120).map(({ id }) => String(id)));
    assert.deepEqual(result.feed, { format: "paged", pageCount: 3, rows: 120, filteredRows: 0, duplicateRows: 0 });
});

test("incomplete pages never return a partial replacement catalog", async () => {
    const first = page(1, 2, 6, previews(1, 2));
    const broken = [
        { statusCode: 429 },
        { statusCode: 200, truncated: true, json: {} },
        { statusCode: 200, json: null },
        { statusCode: 200, json: previews(3, 2) },
        page(2, 2, 6, []),
        page(2, 2, 6, previews(3, 1)),
        page(2, 2, 6, previews(1, 2)),
        page(2, 2, 8, previews(3, 2)),
        page(2, 3, 6, previews(4, 3)),
        page(3, 2, 6, previews(5, 2)),
        page(2, 2, 6, [null, { id: 3 }])
    ];
    for (const issue of broken) {
        const { result, calls } = await retrieve([first, issue]);
        assert.equal(result.ok, false, JSON.stringify(issue));
        assert.equal(result.reason, "catalog-incomplete");
        assert.equal(result.items, undefined);
        assert.equal(result.ids, undefined);
        assert.equal(calls.length, 2);
    }
});

test("valid duplicates and intentional creator filtering are accounted for separately", async () => {
    const { result } = await retrieve([
        page(1, 2, 3, [{ id: "object-5", originalId: 5, creatorId: 42 }, { id: 9, creatorId: 17 }]),
        page(2, 2, 3, [{ id: "preview-b", originalId: 5, creatorId: 42 }])
    ], { catalogLoadMode: "creator", creatorIdFilter: "42" });
    assert.equal(result.ok, true);
    assert.deepEqual(result.ids, ["5"]);
    assert.deepEqual(result.feed, { format: "paged", pageCount: 2, rows: 3, filteredRows: 1, duplicateRows: 1 });
});

test("a bare array or empty feed is accounted for without assuming additional pages", async () => {
    for (const rows of [previews(1, 2), []]) {
        const { result, calls } = await retrieve([{ statusCode: 200, json: rows }]);
        assert.equal(result.ok, true);
        assert.deepEqual(result.ids, rows.map(({ id }) => String(id)));
        assert.equal(result.feed.format, "unpaged");
        assert.equal(result.feed.rows, rows.length);
        assert.equal(calls.length, 1);
    }
    const empty = await retrieve([page(1, 50, 0, [])]);
    assert.deepEqual(empty.result.ids, []);
    assert.equal(empty.result.feed.format, "paged");
});

test("missing creator IDs do not silently drop records from a filtered refresh", async () => {
    const { result } = await retrieve([{ statusCode: 200, json: [{ id: 42 }] }], {
        catalogLoadMode: "creator",
        creatorIdFilter: "42"
    });
    assert.equal(result.ok, false);
    assert.equal(result.reason, "catalog-incomplete");
    assert.equal(result.ids, undefined);
});
