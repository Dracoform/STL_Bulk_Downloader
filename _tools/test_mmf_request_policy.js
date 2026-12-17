const assert = require("node:assert/strict");
const test = require("node:test");
const { resolveOwnCatalog } = require("../electron/mmf-catalog");
const {
    CUSTOMER_PROFILE_URL,
    OBJECT_PREVIEWS_URL,
    requestMmfJson, scopedCookieHeader, classifyDownload, destinationSummary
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

test("first-party redirects for account purposes stay within the cookie scope", () => {
    // The whole-model route legitimately 302s to a per-file download or an
    // object page on the same first-party origin (observed live on model
    // 221153). Those must classify as account routes; the cookie scope is
    // identical because the scoped cookies already apply to the whole origin.
    const wholeToFallback = classifyDownload("whole-model", "https://www.myminifactory.com/download/221153?downloadfile=reaper.stl");
    assert.equal(wholeToFallback.label, "mmf-account");
    assert.equal(wholeToFallback.cookie, true);

    const objectPage = classifyDownload("whole-model", "https://www.myminifactory.com/3d-model/221153/some-slug");
    assert.equal(objectPage.label, "mmf-account");
    assert.equal(objectPage.cookie, true);

    // Individual-file purpose unchanged.
    const fileRoute = classifyDownload("file", "https://www.myminifactory.com/download/123?downloadfile=x.stl");
    assert.equal(fileRoute.label, "mmf-account");

    // Metadata keeps its strict endpoint shape.
    assert.throws(() => classifyDownload("metadata", "https://www.myminifactory.com/3d-model/42/slug"), (error) => error.code === "MMF_DESTINATION_BLOCKED");

    // Live-observed on model 93540: the whole-model account route redirects
    // to a per-file signed asset on the MMF CDN family instead of a
    // generated-zips path. Same trust decision the per-file purpose already
    // makes: MMF-hosted HTTPS, cookie-free, signed query preserved.
    const wholeToCdnAsset = classifyDownload("whole-model", "https://dlcc.myminifactory.com/assets/93540/skull-armians.stl?exp=1700000000&sig=abcdef");
    assert.equal(wholeToCdnAsset.label, "mmf-asset-cdn");
    assert.equal(wholeToCdnAsset.cookie, false, "cookies must never be attached to CDN routes");
    const wholeToDl4 = classifyDownload("whole-model", "https://dl4.myminifactory.com/assets/93540/skull-armians.stl");
    assert.equal(wholeToDl4.label, "mmf-asset-cdn");

    // The CDN family approval does not extend to non-MMF hosts or insecure
    // schemes for whole-model transfers.
    assert.throws(() => classifyDownload("whole-model", "https://cdn.external.invalid/skull.stl"), (error) => error.code === "MMF_DESTINATION_BLOCKED");
    assert.throws(() => classifyDownload("whole-model", "http://dlcc.myminifactory.com/skull.stl"), (error) => error.code === "MMF_DESTINATION_BLOCKED");

    // External, insecure and credentialed targets stay blocked.
    for (const bad of [
        "https://example.invalid/x",
        "http://www.myminifactory.com/download/1?downloadfile=a.stl",
        "https://user@www.myminifactory.com/download/1?downloadfile=a.stl"
    ]) {
        assert.throws(() => classifyDownload("whole-model", bad), (error) => error.code === "MMF_DESTINATION_BLOCKED");
    }
});

test("destination summaries expose path type and transport facts without sensitive data", () => {
    const perFile = destinationSummary(new URL("https://www.myminifactory.com/download/221153?downloadfile=reaper.stl"));
    assert.equal(perFile.pathType, "per-file-download");
    assert.equal(perFile.hostname, "www.myminifactory.com");
    assert.equal(perFile.port, "443");

    const objectPage = destinationSummary(new URL("https://www.myminifactory.com/3d-model/221153/female-reaper-northern"));
    assert.equal(objectPage.pathType, "object-page");

    const cdn = destinationSummary(new URL("https://assets.myminifactory.com/previews/1/x.png"));
    assert.equal(cdn.pathType, "cdn-asset");

    // No slugs, ids-as-strings beyond the classification, queries or secrets
    // may appear in the diagnostic payload.
    const text = JSON.stringify([perFile, objectPage, cdn]);
    assert.doesNotMatch(text, /reaper|downloadfile|\?|221153/);
});

test("blocked classification attaches a sanitized destination summary", () => {
    try {
        classifyDownload("whole-model", "https://external-cdn.invalid/file.zip?sig=SECRET");
        assert.fail("expected rejection");
    } catch (error) {
        assert.equal(error.code, "MMF_DESTINATION_BLOCKED");
        assert.deepEqual({ ...error.destinationSummary }, {
            scheme: "https",
            hostname: "external-cdn.invalid",
            port: "443",
            pathType: "cdn-asset"
        });
        assert.doesNotMatch(error.destinationSummary ? JSON.stringify(error.destinationSummary) : "", /SECRET/);
    }
});
