const assert = require("node:assert/strict");
const test = require("node:test");
const { resolveOwnCatalog } = require("../electron/mmf-catalog");
const {
    CUSTOMER_PROFILE_URL,
    OBJECT_PREVIEWS_URL,
    requestMmfJson, scopedCookieHeader
} = require("../electron/mmf-request-policy");

const sampleHeaders = {
    Accept: "application/json",
    "User-Agent": "Offline fixture",
    Cookie: "PHPSESSID=fixture-php; cf_clearance=fixture-cf",
    Authorization: "Bearer fixture-jwt",
    "X-Publishable-Api-Key": "fixture-key",
    Host: "example.invalid",
    "Proxy-Authorization": "fixture-proxy"
};

test("routes each credential type only to its designated MMF API", async () => {
    const calls = [];
    const request = async (url, options) => calls.push({ url, options });
    const previewsUrl = `${OBJECT_PREVIEWS_URL}?page=2&perPage=50`;

    await requestMmfJson(request, "customer-profile", CUSTOMER_PROFILE_URL, { headers: sampleHeaders, method: "POST" });
    await requestMmfJson(request, "object-previews", previewsUrl, { headers: sampleHeaders, timeoutMs: 1200 });

    assert.equal(calls.length, 2);
    assert.equal(calls[0].url, CUSTOMER_PROFILE_URL);
    assert.equal(calls[0].options.method, "GET");
    assert.deepEqual(calls[0].options.headers, {
        Accept: "application/json",
        "User-Agent": "Offline fixture",
        Authorization: "Bearer fixture-jwt",
        "X-Publishable-Api-Key": "fixture-key"
    });
    assert.equal(calls[1].url, previewsUrl);
    assert.equal(calls[1].options.timeoutMs, 1200);
    assert.deepEqual(calls[1].options.headers, {
        Accept: "application/json",
        "User-Agent": "Offline fixture",
        Cookie: "PHPSESSID=fixture-php; cf_clearance=fixture-cf"
    });
});

test("rejects malformed or out-of-policy destinations before reaching transport", async () => {
    const request = () => assert.fail("A denied request reached transport");
    const blockedDestinations = [
        ["unknown", OBJECT_PREVIEWS_URL],
        ["object-previews", "not a URL"],
        ["object-previews", "https://[invalid]/"],
        ["object-previews", "https://example.invalid/api/data-library/objectPreviews"],
        ["object-previews", OBJECT_PREVIEWS_URL.replace("https:", "http:")],
        ["object-previews", OBJECT_PREVIEWS_URL.replace(".com/", ".com:8443/")],
        ["object-previews", OBJECT_PREVIEWS_URL.replace("//", "//user@")],
        ["object-previews", OBJECT_PREVIEWS_URL.replace("//", "//@")],
        ["object-previews", `${OBJECT_PREVIEWS_URL}/extra`],
        ["object-previews", `${OBJECT_PREVIEWS_URL}\t`],
        ["object-previews", `${OBJECT_PREVIEWS_URL}#fragment`],
        ["object-previews", CUSTOMER_PROFILE_URL],
        ["customer-profile", `${CUSTOMER_PROFILE_URL}?unexpected=1`]
    ];

    for (const [purpose, url] of blockedDestinations) {
        await assert.rejects(requestMmfJson(request, purpose, url, { headers: sampleHeaders }), {
            code: "MMF_DESTINATION_BLOCKED"
        });
    }
});

test("JSON requests return redirects without requesting a second destination", async () => {
    for (const location of ["/api/data-library/objectPreviews?page=2", "http://example.invalid/", "https://example.invalid/"]) {
        const calls = [];
        const response = { statusCode: 302, headers: { location } };
        const request = async (url) => {
            calls.push(url);
            return response;
        };

        assert.equal(await requestMmfJson(request, "object-previews", OBJECT_PREVIEWS_URL), response);
        assert.deepEqual(calls, [OBJECT_PREVIEWS_URL]);
    }
});

test("catalog lookup uses the scoped transport for account and preview pages", async () => {
    const calls = [];
    const responses = [
        { customer: { metadata: { mmf_id: "42" } } },
        { page: 1, perPage: 2, total: 3, items: [{ id: 1 }, { id: 2 }] },
        { page: 2, perPage: 2, total: 3, items: [{ id: 3 }] }
    ];
    const result = await resolveOwnCatalog({
        requestJson: async (url, options) => {
            calls.push({ url, options });
            return { statusCode: 200, json: responses.shift() };
        },
        sleep: async () => {},
        cookie: "PHPSESSID=fixture-php; cf_clearance=fixture-cf",
        medusaJwt: "fixture-jwt",
        medusaPublishableKey: "fixture-key",
        rateLimits: { catalogBatchSize: 2 }
    });

    assert.equal(result.ok, true);
    assert.deepEqual(result.ids, ["1", "2", "3"]);
    assert.deepEqual(calls.map(({ url }) => url), [
        CUSTOMER_PROFILE_URL,
        OBJECT_PREVIEWS_URL,
        `${OBJECT_PREVIEWS_URL}?page=2&perPage=2`
    ]);
    assert.equal(calls[0].options.headers.Authorization, "Bearer fixture-jwt");
    assert.equal(calls[0].options.headers.Cookie, undefined);
    for (const { options } of calls.slice(1)) {
        assert.equal(options.headers.Cookie, "PHPSESSID=fixture-php; cf_clearance=fixture-cf");
        assert.equal(options.headers.Authorization, undefined);
    }
});

test("manual and migrated cookie headers drop unrelated values and ambiguous sessions", () => {
    assert.equal(scopedCookieHeader("PHPSESSID=fixture-a; ignored=other; cf_clearance=fixture-b"),
        "PHPSESSID=fixture-a; cf_clearance=fixture-b");
    assert.equal(scopedCookieHeader("PHPSESSID=fixture-a; PHPSESSID=fixture-b; cf_clearance=fixture-b"), "");
    assert.equal(scopedCookieHeader("PHPSESSID=fixture-a"), "");
});

test("a changed verified account stops discovery before fetching a preview page", async () => {
    let calls = 0;
    const result = await resolveOwnCatalog({
        requestJson: async () => {
            calls++;
            return { statusCode: 200, json: { customer: { metadata: { mmf_id: "99" } } } };
        },
        sleep: async () => {},
        expectedMmfId: "42",
        rateLimits: {}
    });
    assert.equal(result.ok, false);
    assert.match(result.message, /verified account changed/);
    assert.equal(calls, 1);
});
