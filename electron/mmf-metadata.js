const { classifyDownload, normalizeAssetUrl } = require("./mmf-request-policy");

const SENSITIVE_KEY = /^(?:cookie|set[-_]?cookie|phpsessid|cf_clearance|authorization|proxy[-_]?authorization|x[-_]?publishable[-_]?api[-_]?key|medusa[-_]?(?:jwt|auth[-_]?token|publishable[-_]?key)|(?:access|refresh)[-_]?token|sig(?:nature)?)$/i;
const URL_TEXT = /https?:\/\/[^\s"<>]+/gi;
const ENCODED_URL = /https?%3a%2f%2f[^\s"<>]*/gi;
const EMBEDDED_CREDENTIAL = /https?:\/\/|https?%3a%2f%2f|(?:^|[?&])(?:sig(?:nature)?|x-amz-signature|access_token)=|[\x00-\x1f\x7f]/i;

function credentialValues(credentials) {
    return [
        credentials.medusaJwt,
        credentials.medusaPublishableKey,
        ...(credentials.cookie || "").split(/;\s*/).filter((part) => part.includes("="))
            .map((part) => part.slice(part.indexOf("=") + 1))
    ].filter(Boolean);
}

function scrubText(text, secrets) {
    for (const secret of secrets) {
        text = text.split(secret).join("[redacted]");
    }
    return text.replace(URL_TEXT, (url) => {
        // MMF-controlled asset hosts keep their full URL (query included)
        // unless it carries a signature-style token: signed asset links stay
        // runtime-only and are never written to stored metadata. Third-party
        // URLs, encoded/nested credential patterns and secrets are redacted.
        if (/^https:\/\/([a-z0-9-]+\.)*myminifactory\.com\//i.test(url)
            && !/[?&](?:sig(?:nature)?|exp|token|x-amz-signature|access_token)(?:=|%)/i.test(url)
            && !/(https?%3a%2f%2f|https?:\/\/.*https?:\/\/)/i.test(url)) {
            return url;
        }
        if (!url.includes("?")) return url;
        try {
            const route = classifyDownload("file", url);
            if (route.cookie && !EMBEDDED_CREDENTIAL.test(route.url.searchParams.get("downloadfile"))) return url;
        } catch (_error) {
            // Queried URLs outside the stable account route are omitted.
        }
        return "[URL redacted]";
    }).replace(ENCODED_URL, "[URL redacted]").replace(/\b(?:PHPSESSID|cf_clearance|authorization|x-publishable-api-key)\s*[:=][^\r\n]*/gi, "[redacted]");
}

function scrubMetadata(value, credentials, { downloadRoutes = false } = {}) {
    const secrets = credentialValues(credentials);
    const modelId = String(value?.id ?? "");
    const clean = (entry) => {
        if (typeof entry === "string") return scrubText(entry, secrets);
        if (Array.isArray(entry)) return entry.map(clean);
        if (!entry || typeof entry !== "object") return entry;
        return Object.fromEntries(Object.entries(entry)
            .filter(([key]) => !SENSITIVE_KEY.test(key))
            .map(([key, item]) => [scrubText(key, secrets), clean(item)]));
    };
    const result = clean(value);
    if (downloadRoutes && /^\d+$/.test(modelId) && Array.isArray(value.files?.items)) {
        value.files.items.forEach((item, index) => {
            if (typeof item?.filename !== "string" || !item.filename || EMBEDDED_CREDENTIAL.test(item.filename)
                || scrubText(item.filename, secrets) !== item.filename) return;
            if (typeof item.download_url !== "string" || !item.download_url) return;
            // Resolve the raw reference (absolute, scheme-relative,
            // host-relative, bare-host or path-relative — MMF delivers some
            // creator-ZIP routes without a scheme) per RFC 3986 against the
            // first-party origin.
            const resolved = normalizeAssetUrl(item.download_url);
            if (!resolved) return;
            if (/\.zip$/i.test(item.filename)) {
                // Creator-supplied ZIPs keep their original asset route: the
                // canonical per-file query route serves raw STL/LYS files but
                // returns an HTML page for ZIP payloads (verified live).
                result.files.items[index].download_url = resolved;
            } else {
                // Raw STL/LYS files transfer through the canonical per-file
                // account route; the original (possibly signed) URL is
                // deliberately discarded.
                result.files.items[index].download_url =
                    `https://www.myminifactory.com/download/${modelId}?downloadfile=${encodeURIComponent(item.filename)}`;
            }
        });
    }
    return result;
}

module.exports = { credentialValues, scrubMetadata };
