const https = require("node:https");
const fs = require("node:fs");
const { Transform } = require("node:stream");
const { pipeline } = require("node:stream/promises");
const { classifyDownload, scopedCookieHeader, describeRawUrl, normalizeAssetUrl } = require("./mmf-request-policy");
const { publicLookup } = require("./mmf-public-network");
const { scrubMetadata } = require("./mmf-metadata");
const { rootCertificates } = require("node:tls");

const REDIRECT_STATUS = new Set([301, 302, 303, 307, 308]);
const MAX_REDIRECTS = 5;
const MAX_METADATA_BYTES = 16 * 1024 * 1024;
const MAX_ERROR_BYTES = 64 * 1024;

function makeRequest(route, { cookie, accept, signal }) {
    const headers = {
        Accept: accept,
        "Accept-Encoding": "identity",
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:142.0) Gecko/20100101 Firefox/142.0"
    };
    if (route.cookie && cookie) {
        headers.Cookie = cookie;
    }
    return new Promise((resolve, reject) => {
        const request = https.request({
            hostname: route.url.hostname,
            path: route.target,
            headers,
            lookup: publicLookup,
            agent: false,
            rejectUnauthorized: true,
            ca: rootCertificates,
            signal
        }, resolve);
        request.setTimeout(120000, () => request.destroy(new Error("Timeout")));
        request.on("error", reject);
        request.end();
    });
}

function policyError(reason, route, hop, destinationSummary = null, errorCode = "MMF_DESTINATION_BLOCKED") {
    let message = `${reason} (route=${route}, hop=${hop}`;
    if (destinationSummary) {
        message += `, destination=scheme:${destinationSummary.scheme} host:${destinationSummary.hostname} port:${destinationSummary.port}`;
    }
    message += ")";
    const error = new Error(message);
    error.code = errorCode;
    error.destinationSummary = destinationSummary;
    return error;
}

// Sanitized credential facts about the cookie handed to this worker. Never
// exposes cookie values, URLs or session identifiers — only field-name
// presence, distinct-value counts and a coarse verdict. A distinct count
// above 1 means the shell handed over ambiguous credentials.
function describeCookieInput(cookie) {
    const counts = { PHPSESSID: new Set(), cf_clearance: new Set() };
    let malformedFields = 0;
    const present = typeof cookie === "string" && cookie.length > 0;
    if (present) {
        for (const field of cookie.split(";")) {
            const match = /^\s*(PHPSESSID|cf_clearance)=([^\s;,\x00-\x1f\x7f]+)\s*$/.exec(field);
            if (match) {
                counts[match[1]].add(match[2]);
            } else if (field.trim()) {
                malformedFields += 1;
            }
        }
    }
    const verdict = !present ? "absent"
        : malformedFields > 0 ? "malformed"
        : counts.PHPSESSID.size !== 1 || counts.cf_clearance.size !== 1 ? "incomplete-or-ambiguous"
        : "unusable";
    return {
        present,
        phpFields: counts.PHPSESSID.size,
        clearanceFields: counts.cf_clearance.size,
        malformedFields,
        verdict
    };
}

async function readBoundedBody(response, limit) {
    let count = 0;
    const chunks = [];
    for await (const chunk of response) {
        const bytes = Buffer.from(chunk);
        count += bytes.length;
        if (count > limit) return null;
        chunks.push(bytes);
    }
    return Buffer.concat(chunks).toString("utf8");
}

function assetError(code) {
    return Object.assign(new Error("Asset verification failed."), { code });
}

async function saveAsset(response, output, asset, signal) {
    let handle;
    try {
        let verification;
        if (asset) {
            const header = response.headers["content-length"];
            const length = header === undefined ? null : Number(header);
            if (header !== undefined && (typeof header !== "string" || !/^\d+$/.test(header)
                || !Number.isSafeInteger(length))) throw assetError("MMF_ASSET_LENGTH");
            const expected = asset.expectedBytes ?? length;
            if (expected !== null && (expected <= 0 || expected > asset.maxBytes
                || (length !== null && length !== expected))) throw assetError("MMF_ASSET_LENGTH");
            if (/^(?:text\/html|application\/xhtml\+xml)(?:;|$)/i.test(response.headers["content-type"] || "")) {
                throw assetError("MMF_ASSET_HTML");
            }
            let bytes = 0;
            let prefix = Buffer.alloc(0);
            verification = new Transform({
                transform(chunk, _encoding, callback) {
                    bytes += chunk.length;
                    if (bytes > (expected ?? asset.maxBytes)) return callback(assetError("MMF_ASSET_LENGTH"));
                    if (prefix.length < 512) prefix = Buffer.concat([prefix, chunk.subarray(0, 512 - prefix.length)]);
                    callback(null, chunk);
                },
                flush(callback) {
                    if (!bytes || (expected !== null && bytes !== expected)) return callback(assetError("MMF_ASSET_LENGTH"));
                    if (/^\s*<(?:!doctype\s+html|html|head|body)\b/i.test(prefix.toString("utf8"))) {
                        return callback(assetError("MMF_ASSET_HTML"));
                    }
                    callback();
                }
            });
        }
        handle = await fs.promises.open(output, "wx", 0o600);
        const destination = handle.createWriteStream();
        if (verification) await pipeline(response, verification, destination, { signal });
        else await pipeline(response, destination);
    } catch (error) {
        response.destroy();
        if (handle) {
            await handle.close();
            await fs.promises.rm(output, { force: true });
        }
        throw error;
    }
}

function classifyDisposition(header) {
    const value = String(header || "").toLowerCase();
    if (value.startsWith("attachment")) return "attachment";
    if (value.startsWith("inline")) return "inline";
    return "none";
}

async function download({ purpose, url, output, accept, cookie, asset, signal }, request = makeRequest) {
    // Cached-metadata healing at the transfer boundary: raw metadata URLs may
    // be scheme-less ("www.myminifactory.com/…", "download/…") or relative.
    // Resolve them per RFC 3986 against the first-party origin before any
    // classification; keep the structural facts for sanitized diagnostics.
    const urlFacts = describeRawUrl(url);
    const resolvedUrl = normalizeAssetUrl(url);
    if (!resolvedUrl) {
        const error = policyError("unapproved-destination", "initial", 0, {
            scheme: "unknown", hostname: "unparseable", port: "unknown", pathType: `raw-${urlFacts.shape}`
        });
        console.error(`[MMF] URL lifecycle diagnostics: present=${urlFacts.present} isString=${urlFacts.isString} empty=${urlFacts.empty} shape=${urlFacts.shape} hasQuery=${urlFacts.hasQuery} length=${urlFacts.length} normalizedParseable=false stage=download-entry`);
        throw error;
    }
    if (urlFacts.shape !== "absolute-https") {
        console.error(`[MMF] URL lifecycle diagnostics: shape=${urlFacts.shape} normalizedParseable=true stage=download-entry (resolved against the first-party origin)`);
    }
    url = resolvedUrl;
    const accountCookie = scopedCookieHeader(cookie);
    let source = "initial";
    let visitedExternal = false;
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
        signal?.throwIfAborted();
        let route;
        try {
            route = classifyDownload(purpose, url);
        } catch (error) {
            throw policyError("unapproved-destination", source, hop,
                error.destinationSummary || { scheme: "unknown", hostname: "unparseable", port: "unknown", pathType: "unparseable" });
        }
        if (visitedExternal && route.cookie) {
            throw policyError("external-to-account-redirect", source, hop);
        }
        if (route.cookie && !accountCookie) {
            const credentials = describeCookieInput(cookie);
            console.error(`[MMF] Credential diagnostics: stage=transfer-handoff source=shell-worker-stdin present=${credentials.present ? 1 : 0} phpFields=${credentials.phpFields} clearanceFields=${credentials.clearanceFields} malformedFields=${credentials.malformedFields} verdict=${credentials.verdict}`);
            // A credential-scope problem, not a destination-policy rejection:
            // the route itself is approved, the session cookies did not arrive
            // (or arrived malformed/ambiguous). Distinct exit path (91) so the
            // pipeline can report the difference to the user.
            throw policyError("missing-scoped-cookie", route.label, hop, null, "MMF_MISSING_SCOPED_COOKIE");
        }
        visitedExternal ||= !route.cookie;
        let response;
        try {
            response = await request(route, { accept, cookie: route.cookie ? accountCookie : undefined, signal });
        } catch (error) {
            if (error.code === "MMF_PRIVATE_NETWORK") {
                throw policyError("non-public-destination", route.label, hop);
            }
            throw error;
        }
        if (!REDIRECT_STATUS.has(response.statusCode)) {
            const status = response.statusCode;
            let challenge = response.headers["cf-mitigated"] === "challenge" ? "challenge" : "";
            if (status !== 200) {
                const body = await readBoundedBody(response, MAX_ERROR_BYTES);
                if (!challenge && status === 403 && body && /(?:\/cdn-cgi\/challenge-platform\/|cf-chl-)/i.test(body)) {
                    challenge = "challenge";
                }
                const retryAfter = response.headers["retry-after"];
                return {
                    status,
                    challenge,
                    route: route.label || "unlabeled",
                    contentType: String(response.headers["content-type"] || "unknown").split(";")[0],
                    contentDisposition: classifyDisposition(response.headers["content-disposition"]),
                    hops: hop,
                    ...(typeof retryAfter === "string" ? { retryAfter } : {})
                };
            }
            if (response.headers["content-encoding"] && response.headers["content-encoding"] !== "identity") {
                response.destroy();
                throw new Error("Unsupported response encoding");
            }
            if (purpose === "metadata") {
                const body = await readBoundedBody(response, MAX_METADATA_BYTES);
                const modelId = route.url.pathname.split("/").pop();
                let record;
                try {
                    record = JSON.parse(body);
                } catch (_error) {
                    return { status: 422, challenge: "" };
                }
                if (!record || String(record.id) !== modelId || typeof record.name !== "string") {
                    return { status: 422, challenge: "" };
                }
                const safe = scrubMetadata(record, { cookie: accountCookie }, { downloadRoutes: Boolean(output) });
                if (!output) {
                    const sources = Array.isArray(record.files?.items) ? record.files.items.map((row) => row?.download_url) : [];
                    return { status, challenge, metadata: safe, sources };
                }
                await fs.promises.writeFile(output, JSON.stringify(safe), { flag: "wx", mode: 0o600 });
            } else {
                await saveAsset(response, output, asset, signal);
            }
            return { status, challenge, route: route.label || "unlabeled", contentType: String(response.headers["content-type"] || "unknown").split(";")[0], contentDisposition: classifyDisposition(response.headers["content-disposition"]), hops: hop };
        }

        const locations = response.headersDistinct?.location ?? [response.headers.location];
        response.destroy();
        if (hop === MAX_REDIRECTS) {
            throw policyError("redirect-limit", route.label, hop);
        }
        const location = locations[0];
        if (locations.length !== 1 || typeof location !== "string" || !location
            || /[^\x21-\x7e]/.test(location)) {
            throw policyError("invalid-redirect-location", route.label, hop);
        }
        if (location.startsWith("/") && !location.startsWith("//")) {
            url = route.url.origin + location;
        } else {
            // Absolute targets are passed to classification and the transport unchanged.
            url = location;
        }
        source = route.label;
    }
}

// Binary STL layout: 80-byte header, uint32 triangle count, then exactly
// 50 bytes per triangle. A structurally valid STL satisfies
// size === 84 + 50 * count exactly. ASCII STLs (starting with "solid" and
// containing facet blocks) have no byte-length relation and are accepted.
function validateStlStructure(filePath) {
    let size;
    try {
        size = fs.statSync(filePath).size;
    } catch (_error) {
        return { valid: false, reason: "unreadable" };
    }
    if (!/\.stl(\.part)?$/i.test(filePath)) {
        return { valid: true, reason: "not-stl" };
    }

    let head;
    try {
        head = Buffer.alloc(Math.min(size, 84));
        const handle = fs.openSync(filePath, "r");
        fs.readSync(handle, head, 0, head.length, 0);
        fs.closeSync(handle);
    } catch (_error) {
        return { valid: false, reason: "unreadable", size };
    }

    if (size >= 84) {
        const triangleCount = head.readUInt32LE(80);
        const expected = 84 + triangleCount * 50;
        if (size === expected) {
            return { valid: true, reason: "binary", triangleCount, size };
        }
        if (triangleCount > 50_000_000) {
            return { valid: false, reason: "implausible-triangle-count", triangleCount, size };
        }
        // Size mismatch: fall through to the binary-evidence check and the
        // ASCII probe below instead of rejecting here — a padded/oversized
        // binary payload (or one whose header merely starts with "solid") is
        // valid STL data, while an undersized one is still rejected.
    }

    // ASCII STL fallback: no byte-length relation, accepted via facet content.
    // Before rejecting: a binary STL whose 80-byte header happens to start
    // with "solid" (common exporter quirk) and whose byte size is not exactly
    // 84 + 50 * count (padded/oversized payloads, observed live on model
    // 93540's skull-armians.stl) must not be misclassified as ASCII garbage.
    // Binary evidence = NUL bytes in the payload region: real ASCII STL text
    // never contains NULs, and HTML/JSON error pages never do either, so
    // those rejections are preserved. Oversized/padded binaries are accepted
    // with an advisory (transport already verified the transfer was
    // complete); undersized payloads are still rejected — a payload smaller
    // than its own declared triangle data is incomplete.
    if (size >= 84) {
        const triangleCount = head.readUInt32LE(80);
        if (triangleCount > 0 && triangleCount <= 50_000_000) {
            const expected = 84 + triangleCount * 50;
            if (size >= expected) {
                const probe = Buffer.alloc(Math.min(size, 4096));
                try {
                    const handle = fs.openSync(filePath, "r");
                    fs.readSync(handle, probe, 0, probe.length, 0);
                    fs.closeSync(handle);
                } catch (_error) {
                    return { valid: false, reason: "unreadable", size };
                }
                if (probe.includes(0)) {
                    return {
                        valid: true, reason: "binary", triangleCount, size,
                        ...(size !== expected ? { expected, sizeAdvisory: true } : {})
                    };
                }
            }
        }
    }
    try {
        const probe = Buffer.alloc(Math.min(size, 4096));
        const handle = fs.openSync(filePath, "r");
        fs.readSync(handle, probe, 0, probe.length, 0);
        fs.closeSync(handle);
        const text = probe.toString("utf8");
        if (/^\s*solid\b/i.test(text) && /\bfacet\b|endsolid/i.test(text)) {
            return { valid: true, reason: "ascii", size };
        }
    } catch (_error) {
        // fall through to structural failure
    }
    if (size >= 84) {
        const triangleCount = head.readUInt32LE(80);
        if (triangleCount > 0 && triangleCount <= 50_000_000) {
            const expected = 84 + triangleCount * 50;
            return { valid: false, reason: "size-mismatch", triangleCount, expected, size };
        }
    }
    return { valid: false, reason: size < 84 ? "too-small" : "size-mismatch", size };
}

async function main() {
    const [purpose, output, accept] = process.argv.slice(2);
    let input = "";
    process.stdin.setEncoding("utf8");
    for await (const chunk of process.stdin) {
        input += chunk;
        if (input.length > 128 * 1024) throw new Error("Transfer input exceeds its limit.");
    }
    const [url, cookie] = input.split("\0");
    const result = await download({ purpose, url, output, accept, cookie });
    // Sanitized transfer diagnostics: transport facts only (route class,
    // status, content type, content-disposition class, redirect count) —
    // never URLs, query parameters or credentials. HTTP 200 alone does not
    // establish a successful asset download.
    if (["file", "whole-model", "test"].includes(purpose)) {
        const parts = [
            `route=${result.route || "initial"}`,
            `status=${result.status}`,
            `contentType=${result.contentType || "unknown"}`,
            `contentDisposition=${result.contentDisposition || "none"}`,
            `hops=${result.hops ?? 0}`
        ];
        if (result.challenge) parts.push("challenge=yes");
        console.error(`[MMF] Transfer diagnostics: ${parts.join(" ")}`);
    }
    if (["file", "whole-model", "test"].includes(purpose) && output) {
        const structure = validateStlStructure(output);
        if (!structure.valid && structure.reason !== "not-stl") {
            fs.rmSync(output, { force: true });
            const detail = structure.triangleCount !== undefined
                ? ` triangleCount=${structure.triangleCount}`
                : "";
            const expected = structure.expected !== undefined ? ` expectedSize=${structure.expected}` : "";
            throw Object.assign(new Error(`STL structure invalid (${structure.reason}) in output file.${detail}${expected} actualSize=${structure.size ?? "unknown"}`), { code: "MMF_STL_STRUCTURE" });
        }
        if (structure.valid && structure.sizeAdvisory) {
            // Advisory only: the payload is kept; the STL header's own byte
            // accounting disagrees with the delivered size (upstream metadata
            // inconsistency, observed live on model 93540).
            console.error(`[MMF] STL structure advisory: reason=${structure.reason} triangleCount=${structure.triangleCount} expectedSize=${structure.expected} actualSize=${structure.size} — payload kept (transport transfer completed; header size accounting disagrees, likely upstream metadata inconsistency).`);
        }
    }
    process.stdout.write(`${result.status} ${result.challenge}\n`);
}

if (require.main === module) {
    main().catch((error) => {
        if (error.code === "MMF_MISSING_SCOPED_COOKIE") {
            console.error(`[MMF] Download incomplete: ${error.message}`);
            console.error("[MMF] The session cookies did not reach the transfer worker. Re-capture the session in the app, then retry.");
            process.exitCode = 91;
        } else if (error.code === "MMF_DESTINATION_BLOCKED") {
            console.error(`[MMF] Download incomplete: ${error.message}`);
            process.exitCode = 90;
        } else if (error.code === "MMF_STL_STRUCTURE") {
            // Distinguishable from a network failure: the HTTP transfer
            // itself completed (status 200 + diagnostics above); local
            // structural validation rejected the payload afterwards.
            console.error(`[MMF] Download incomplete: local STL structure validation rejected the downloaded payload (HTTP transfer completed successfully). ${error.message}`);
            process.exitCode = 24;
        } else {
            console.error(`[MMF] Download incomplete: transfer or output failure. ${error.message || ""}`.trimEnd());
            process.exitCode = ["ENOSPC", "EACCES", "EPERM", "EROFS"].includes(error.code) ? 23 : 1;
        }
    });
}

module.exports = { download, validateStlStructure, describeCookieInput };
