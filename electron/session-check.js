const { extractMmfCustomerProfile } = require("./mmf-catalog");

function sessionResult(reason, message, properties = {}) {
    return { ok: true, valid: false, reason, message, ...properties };
}

function rejectedBearerToken(challenge) {
    if (typeof challenge !== "string" || !/^Bearer[ \t]+/i.test(challenge)) return false;
    const attributes = challenge.replace(/^Bearer[ \t]+/i, "").match(/(?:[^",]+|"(?:[^"\\]|\\.)*")+/g) || [];
    return attributes.some((attribute) => /^\s*error[ \t]*=[ \t]*"invalid_token"\s*$/i.test(attribute));
}

function classifyAccountCheck(response, expectedAccount) {
    const status = response?.statusCode;
    if (response?.headers?.["cf-mitigated"] === "challenge") {
        return sessionResult("challenge", "The service presented an access challenge. Sign in again if required.");
    }
    if (status === 401) {
        const challenge = response.headers?.["www-authenticate"];
        if (rejectedBearerToken(challenge)) {
            return sessionResult("token-expired", "The account token was explicitly rejected. Capture a fresh session.", { expired: true });
        }
        return sessionResult("authorization-required", "The account check requires authorization. Capture a fresh session.");
    }
    if (status === 403) {
        return sessionResult("denied", "The service denied the account check.");
    }
    if (status === 429 || status === 503 && response.headers?.["retry-after"]) {
        return sessionResult("deferred", "The service asked this application to wait.");
    }
    if (status === 200 && !response.truncated) {
        const { mmfId } = extractMmfCustomerProfile(response.json);
        if (!/^\d+$/.test(mmfId)) {
            return sessionResult("unknown", "The service did not return a verifiable account identity.");
        }
        if (expectedAccount && expectedAccount !== mmfId) {
            return sessionResult("account-mismatch", "The verified account changed. Capture a fresh session.");
        }
        return sessionResult("verified-account", "Shop account verified. The download cookie is unchecked.", { valid: true, cookieVerified: false });
    }
    return sessionResult("unknown", "The account response could not be verified.");
}

module.exports = { classifyAccountCheck, sessionResult };
