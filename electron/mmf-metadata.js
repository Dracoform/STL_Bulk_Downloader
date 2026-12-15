const { classifyDownload } = require("./mmf-request-policy");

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
        if (/^https:\/\/dlcc\.myminifactory\.com(?:\/|$)/i.test(url)) return "[URL redacted]";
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
            // Every declared file — raw STL/LYS and creator-supplied ZIP alike
            // — transfers through the canonical per-file account route. The
            // original download URL (which may be host-specific, signed, or
            // contain secrets) is deliberately discarded: the account route
            // 302s to the actual asset location, keeping account cookies on
            // the first-party origin only.
            if (typeof item.download_url === "string" && item.download_url) {
                result.files.items[index].download_url =
                    `https://www.myminifactory.com/download/${modelId}?downloadfile=${encodeURIComponent(item.filename)}`;
            }
        });
    }
    return result;
}

module.exports = { credentialValues, scrubMetadata };
