const assert = require("node:assert/strict");
const test = require("node:test");
const { classifyAccountCheck, sessionResult } = require("../electron/session-check");

test("refusal, throttle, challenge and unverifiable responses have distinct non-valid outcomes", () => {
    for (const [response, expected] of [
        [{ statusCode: 403 }, "denied"],
        [{ statusCode: 401 }, "authorization-required"],
        [{ statusCode: 403, headers: { "cf-mitigated": "challenge" } }, "challenge"],
        [{ statusCode: 429 }, "deferred"],
        [{ statusCode: 503, headers: { "retry-after": "5" } }, "deferred"],
        [{ statusCode: 200, json: { message: "unauthorized" } }, "unknown"],
        [{ statusCode: 302 }, "unknown"]
    ]) {
        const result = classifyAccountCheck(response);
        assert.equal(result.valid, false);
        assert.equal(result.expired, undefined);
        assert.equal(result.reason, expected);
    }
    assert.equal(sessionResult("unknown", "Offline").valid, false);
});

test("only explicit bearer invalidation marks expiry and only verified identities pass", () => {
    assert.equal(classifyAccountCheck({
        statusCode: 401,
        headers: { "www-authenticate": 'Bearer error="invalid_token"' }
    }).expired, true);
    const response = { statusCode: 200, json: { customer: { metadata: { mmf_id: "42" } } } };
    assert.equal(classifyAccountCheck(response, "42").valid, true);
    assert.equal(classifyAccountCheck(response, "99").reason, "account-mismatch");
});

test("workflow log text cannot clear persisted or in-memory credentials", () => {
    const fs = require("node:fs");
    const path = require("node:path");
    const source = fs.readFileSync(path.resolve(__dirname, "../electron/main.js"), "utf8");
    assert.doesNotMatch(source, /looksLikeCookieExpiration|cookieExpiredNotified|clearSavedCookie/);
});
