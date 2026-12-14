const CUSTOMER_PROFILE_URL = "https://api-shop-manager.myminifactory.com/store/customers/me";
const OBJECT_PREVIEWS_URL = "https://www.myminifactory.com/api/data-library/objectPreviews";

const commonHeaders = ["accept", "user-agent"];
const requestPolicies = new Map([
    ["customer-profile", {
        endpoint: new URL(CUSTOMER_PROFILE_URL),
        allowQuery: false,
        headers: new Set([...commonHeaders, "authorization", "x-publishable-api-key"])
    }],
    ["object-previews", {
        endpoint: new URL(OBJECT_PREVIEWS_URL),
        allowQuery: true,
        headers: new Set([...commonHeaders, "cookie"])
    }]
]);

const SESSION_COOKIE_NAMES = ["PHPSESSID", "cf_clearance"];

function scopedCookieHeader(header) {
    const byName = new Map(SESSION_COOKIE_NAMES.map((name) => [name, new Set()]));
    for (const field of typeof header === "string" ? header.split(";") : []) {
        const match = /^\s*(PHPSESSID|cf_clearance)=([^\s;,\x00-\x1f\x7f]+)\s*$/.exec(field);
        if (match) {
            byName.get(match[1]).add(match[2]);
        }
    }
    if ([...byName.values()].some((values) => values.size !== 1)) {
        return "";
    }
    return SESSION_COOKIE_NAMES.map((name) => `${name}=${[...byName.get(name)][0]}`).join("; ");
}

function destinationBlocked() {
    const error = new Error("MMF request rejected by destination policy.");
    error.code = "MMF_DESTINATION_BLOCKED";
    return error;
}

async function requestMmfJson(requestJson, purpose, rawUrl, options = {}) {
    const policy = requestPolicies.get(purpose);
    const authority = typeof rawUrl === "string" && /^https:\/\/([^/?#]+)/i.exec(rawUrl);
    if (!policy || !authority || authority[1].includes("@") || /[\s\\#]|[\u0000-\u001f\u007f]/.test(rawUrl)) {
        throw destinationBlocked();
    }

    let url;
    try {
        url = new URL(rawUrl);
    } catch (_error) {
        throw destinationBlocked();
    }

    if (url.origin !== policy.endpoint.origin || url.pathname !== policy.endpoint.pathname
        || (!policy.allowQuery && rawUrl.includes("?"))) {
        throw destinationBlocked();
    }

    const headers = {};
    for (const [name, value] of Object.entries(options.headers || {})) {
        if (policy.headers.has(name.toLowerCase())) {
            if (name.toLowerCase() === "cookie") {
                const cookie = scopedCookieHeader(value);
                if (cookie) {
                    headers.Cookie = cookie;
                }
            } else {
                headers[name] = value;
            }
        }
    }

    // The JSON transport returns redirect responses to its caller without following them.
    return requestJson(url.href, {
        headers,
        method: "GET",
        timeoutMs: options.timeoutMs,
        maxResponseBytes: options.maxResponseBytes
    });
}

const MMF_ORIGIN = "https://www.myminifactory.com";
const IMAGE_ORIGIN = "https://dl4.myminifactory.com";
const ZIP_ORIGIN = "https://dlcc.myminifactory.com";

function classifyDownload(purpose, rawUrl) {
    // Match the exact authority before URL parsing so parser normalization cannot
    // expand the allowlist. Keep the original request target for signed assets.
    const match = /^https:\/\/([^/?#]+)(\/[^?#]*)(\?[^#]*)?$/.exec(rawUrl);
    const invalid = /[^\x21-\x7e]|[\\<>"{}|`^]/;
    if (!match || invalid.test(rawUrl)) {
        throw destinationBlocked();
    }
    const url = new URL(rawUrl);
    if (url.pathname !== match[2] || url.origin !== `https://${match[1]}`) {
        throw destinationBlocked();
    }
    const result = { url, target: match[2] + (match[3] || ""), cookie: false };
    if (url.origin === MMF_ORIGIN) {
        const metadata = purpose === "metadata" && /^\/api\/v2\/objects\/\d+$/.test(url.pathname) && !match[3];
        const whole = purpose === "whole-model" && /^\/download\/\d+$/.test(url.pathname) && !match[3];
        const file = (purpose === "file" || purpose === "test") && /^\/download\/\d+$/.test(url.pathname)
            && [...url.searchParams].length === 1 && Boolean(url.searchParams.get("downloadfile"));
        if (metadata || whole || file) {
            return { ...result, cookie: true, label: "mmf-account" };
        }
    }
    if (purpose === "image" && url.origin === IMAGE_ORIGIN && url.pathname.startsWith("/object-images/")) {
        return { ...result, label: "public-image" };
    }
    if (["whole-model", "file", "test"].includes(purpose) && url.origin === ZIP_ORIGIN
        && url.pathname.includes("/generated-zips/") && url.searchParams.get("exp") && url.searchParams.get("sig")) {
        return { ...result, label: "signed-archive" };
    }
    throw destinationBlocked();
}

module.exports = { CUSTOMER_PROFILE_URL, OBJECT_PREVIEWS_URL, requestMmfJson, classifyDownload, scopedCookieHeader, SESSION_COOKIE_NAMES };
