const https = require("node:https");
const fs = require("node:fs");
const { pipeline } = require("node:stream/promises");
const { classifyDownload, scopedCookieHeader } = require("./mmf-request-policy");
const { publicLookup } = require("./mmf-public-network");
const { scrubMetadata } = require("./mmf-metadata");
const { rootCertificates } = require("node:tls");

const REDIRECT_STATUS = new Set([301, 302, 303, 307, 308]);
const MAX_REDIRECTS = 5;
const MAX_METADATA_BYTES = 16 * 1024 * 1024;
const MAX_ERROR_BYTES = 64 * 1024;

function makeRequest(route, { cookie, accept }) {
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
            ca: rootCertificates
        }, resolve);
        request.setTimeout(120000, () => request.destroy(new Error("Timeout")));
        request.on("error", reject);
        request.end();
    });
}

function policyError(reason, route, hop) {
    const error = new Error(`${reason} (route=${route}, hop=${hop})`);
    error.code = "MMF_DESTINATION_BLOCKED";
    return error;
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

async function saveAsset(response, output) {
    let handle;
    try {
        handle = await fs.promises.open(output, "wx", 0o600);
        await pipeline(response, handle.createWriteStream());
    } catch (error) {
        response.destroy();
        if (handle) {
            await handle.close();
            await fs.promises.rm(output, { force: true });
        }
        throw error;
    }
}

async function download({ purpose, url, output, accept, cookie }, request = makeRequest) {
    const accountCookie = scopedCookieHeader(cookie);
    let source = "initial";
    let visitedExternal = false;
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
        let route;
        try {
            route = classifyDownload(purpose, url);
        } catch (_error) {
            throw policyError("unapproved-destination", source, hop);
        }
        if (visitedExternal && route.cookie) {
            throw policyError("external-to-account-redirect", source, hop);
        }
        if (route.cookie && !accountCookie) {
            throw policyError("missing-scoped-cookie", route.label, hop);
        }
        visitedExternal ||= !route.cookie;
        let response;
        try {
            response = await request(route, { accept, cookie: route.cookie ? accountCookie : undefined });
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
                return { status, challenge };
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
                const safe = scrubMetadata(record, { cookie: accountCookie }, { downloadRoutes: true });
                await fs.promises.writeFile(output, JSON.stringify(safe), { flag: "wx", mode: 0o600 });
            } else {
                await saveAsset(response, output);
            }
            return { status, challenge };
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
    process.stdout.write(`${result.status} ${result.challenge}\n`);
}

if (require.main === module) {
    main().catch((error) => {
        if (error.code === "MMF_DESTINATION_BLOCKED") {
            console.error(`[MMF] Download incomplete: ${error.message}`);
            process.exitCode = 90;
        } else {
            console.error("[MMF] Download incomplete: transfer or output failure.");
            process.exitCode = ["ENOSPC", "EACCES", "EPERM", "EROFS"].includes(error.code) ? 23 : 1;
        }
    });
}

module.exports = { download };
