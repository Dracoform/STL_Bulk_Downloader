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

function destinationSummary(url) {
    try {
        const summary = {
            scheme: url.protocol.replace(":", ""),
            hostname: url.hostname,
            port: url.port || (url.protocol === "https:" ? "443" : "80")
        };
        // Safe route-type classification: identifies the rejected path shape
        // without exposing slugs, identifiers, queries, or credentials.
        summary.pathType = classifyPathType(url);
        return summary;
    } catch (_error) {
        return null;
    }
}

function classifyPathType(url) {
    if (url.hostname !== "www.myminifactory.com") {
        return "cdn-asset";
    }
    if (/^\/download\/\d+$/.test(url.pathname) && !url.search) {
        return "whole-model-download";
    }
    if (/^\/download\/\d+$/.test(url.pathname) && url.searchParams.get("downloadfile")) {
        return "per-file-download";
    }
    if (/^\/3d-model\//.test(url.pathname)) {
        return "object-page";
    }
    if (/^\/api\//.test(url.pathname)) {
        return "api-route";
    }
    if (/^\/users\//.test(url.pathname)) {
        return "profile-page";
    }
    return "other-first-party";
}

function safeUrl(rawUrl) {
    try {
        return new URL(rawUrl);
    } catch (_error) {
        return null;
    }
}

// Structural, value-free facts about a raw metadata URL field. Never exposes
// the URL itself, query values, credentials or signed tokens.
function describeRawUrl(rawUrl) {
    const facts = {
        present: rawUrl !== null && rawUrl !== undefined,
        isString: typeof rawUrl === "string"
    };
    if (!facts.present) {
        facts.empty = true;
        facts.shape = "empty";
        return facts;
    }
    const value = typeof rawUrl === "string" ? rawUrl.trim() : "";
    facts.empty = value.length === 0;
    if (!facts.isString) {
        facts.shape = "not-a-string";
        return facts;
    }
    if (facts.empty) {
        facts.shape = "empty";
        return facts;
    }
    facts.hasQuery = value.includes("?");
    facts.length = value.length;
    if (/^https:\/\//i.test(value)) facts.shape = "absolute-https";
    else if (/^\/\//.test(value)) facts.shape = "scheme-relative";
    else if (/^\//.test(value)) facts.shape = "host-absolute";
    else if (/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) facts.shape = "absolute-other-scheme";
    else if (/^[a-z0-9.-]+\.[a-z]{2,}(\/|$|\?)/i.test(value)) facts.shape = "bare-host";
    else facts.shape = "path-relative";
    const normalized = normalizeAssetUrl(value);
    facts.normalizedParseable = Boolean(normalized);
    return facts;
}

// Resolves a raw metadata URL reference into an absolute HTTPS URL, per
// RFC 3986 reference resolution against the first-party origin. MMF delivers
// some creator-ZIP routes without a scheme ("www.myminifactory.com/…",
// "download/…") — those are unusable and undiagnosable unless resolved here.
// No endpoint is invented: only the reference base is applied. Returns null
// when the value cannot be resolved into a parseable URL.
function normalizeAssetUrl(rawUrl) {
    if (typeof rawUrl !== "string") return null;
    let value = rawUrl.trim();
    if (!value) return null;
    // Redaction/invalidity sentinels are NOT URLs: normalizing them into
    // plausible first-party routes would mask the fact that the real route
    // was lost or damaged upstream.
    if (/^(?:\[URL redacted\]|invalid-url)$/i.test(value)) return null;
    if (/^\/\//.test(value)) value = `https:${value}`;
    else if (/^\//.test(value)) value = `https://www.myminifactory.com${value}`;
    else if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) {
        if (/^[a-z0-9.-]+\.myminifactory\.com(\/|$|\?)/i.test(value)) {
            value = `https://${value}`;
        } else {
            value = `https://www.myminifactory.com/${value.replace(/^\/+/, "")}`;
        }
    }
    return safeUrl(value) ? value : null;
}

function blockedDestination(rawUrl) {
    const error = destinationBlocked();
    const parsed = rawUrl instanceof URL ? rawUrl : safeUrl(rawUrl);
    error.destinationSummary = parsed ? destinationSummary(parsed) : null;
    return error;
}

// Individual-file transfers (STL-039) redirect from the account route to a
// signed asset URL on MyMiniFactory's own CDN family. The exact subdomain and
// path shape for per-file assets is not a documented constant (unlike the
// generated-zips route), so any MMF-controlled HTTPS subdomain is accepted as
// a public, cookie-free destination. Signed query strings are preserved
// verbatim; account cookies are never sent to these routes and private
// addresses are still rejected by the transport lookup.
function isMmfAssetHost(url) {
    return url.protocol === "https:"
        && !url.username && !url.password
        // Non-standard ports are not part of the CDN family; the exact-host
        // checks elsewhere compare origins, so a :8443 asset URL must not
        // slip through host-suffix matching alone.
        && (url.port === "" || url.port === "443")
        && url.hostname !== "www.myminifactory.com"
        && (url.hostname === "myminifactory.com" || url.hostname.endsWith(".myminifactory.com"));
}

function classifyDownload(purpose, rawUrl) {
    // Match the exact authority before URL parsing so parser normalization cannot
    // expand the allowlist. Keep the original request target for signed assets.
    const match = /^https:\/\/([^/?#]+)(\/[^?#]*)(\?[^#]*)?$/.exec(rawUrl);
    const invalid = /[^\x21-\x7e]|[\\<>"{}|`^]/;
    if (!match || invalid.test(rawUrl)) {
        throw blockedDestination(rawUrl);
    }
    const url = new URL(rawUrl);
    if (url.pathname !== match[2] || url.origin !== `https://${match[1]}`) {
        throw blockedDestination(url);
    }
    const result = { url, target: match[2] + (match[3] || ""), cookie: false };
    if (url.origin === MMF_ORIGIN) {
        // First-party destinations for account-bearing purposes stay inside
        // the exact cookie scope the browser model already applies: the
        // account cookies are scoped to this origin's root, so any HTTPS path
        // on it is an equally-scoped destination. Legitimate flows redirect
        // between /download/<id>, per-file downloads and object pages.
        if (purpose === "metadata") {
            const metadata = /^\/api\/v2\/objects\/\d+$/.test(url.pathname) && !match[3];
            if (metadata) {
                return { ...result, cookie: true, label: "mmf-account" };
            }
        } else if (["whole-model", "file", "test"].includes(purpose)) {
            return { ...result, cookie: true, label: "mmf-account" };
        }
    }
    if (purpose === "image" && url.origin === IMAGE_ORIGIN && url.pathname.startsWith("/object-images/")) {
        return { ...result, label: "public-image" };
    }
    if (purpose === "image" && isMmfAssetHost(url)) {
        return { ...result, label: "mmf-asset-image" };
    }
    if (["whole-model", "file", "test"].includes(purpose) && url.origin === ZIP_ORIGIN
        && url.pathname.includes("/generated-zips/") && url.searchParams.get("exp") && url.searchParams.get("sig")) {
        return { ...result, label: "signed-archive" };
    }
    if (["file", "test", "whole-model"].includes(purpose) && isMmfAssetHost(url)) {
        // whole-model inclusion (live-observed on model 93540): the account
        // download route 302s to a per-file signed asset on the MMF CDN
        // family (e.g. dlcc.myminifactory.com) instead of the generated-zips
        // path for single-file models. The security model is identical to
        // the per-file case this policy already approves: exact HTTPS
        // authority under MMF's own domain, no credentials ever attached,
        // signed query preserved verbatim, private addresses still rejected
        // by the transport lookup.
        return { ...result, label: "mmf-asset-cdn" };
    }
    throw blockedDestination(url);
}

module.exports = { CUSTOMER_PROFILE_URL, OBJECT_PREVIEWS_URL, requestMmfJson, classifyDownload, scopedCookieHeader, SESSION_COOKIE_NAMES, destinationSummary, describeRawUrl, normalizeAssetUrl };
