const { rootCertificates } = require("node:tls");
const { publicLookup } = require("./mmf-public-network");

function createMmfJsonTransport(https) {
    return function requestJson(url, options, signal) {
        signal.throwIfAborted();
        const { headers, method, timeoutMs = 25000, maxResponseBytes = 2_000_000 } = options;

        return new Promise((resolve, reject) => {
            let response;
            let cancelling = false;
            const finish = (error, value) => {
                if (cancelling) return;
                signal.removeEventListener("abort", cancel);
                if (error) reject(error);
                else resolve(value);
            };
            const cancel = () => {
                cancelling = true;
                const cancelled = () => {
                    signal.removeEventListener("abort", cancel);
                    reject(signal.reason);
                };
                const waitForClose = typeof req.closed === "boolean" && !req.closed;
                if (waitForClose) req.once("close", cancelled);
                response?.destroy();
                req.destroy?.();
                if (!waitForClose) cancelled();
            };

            const req = https.request(url, {
                method, headers, lookup: publicLookup, agent: false, rejectUnauthorized: true, ca: rootCertificates
            }, (res) => {
                response = res;
                const chunks = [];
                let received = 0;
                let truncated = false;
                const statusCode = res.statusCode || 0;
                const headers = res.headers || {};
                res.on("data", (chunk) => {
                    const bytes = Buffer.from(chunk);
                    received += bytes.length;
                    if (received > maxResponseBytes) {
                        truncated = true;
                        finish(null, { statusCode, headers, text: "", json: null, truncated });
                        res.destroy();
                        return;
                    }
                    chunks.push(bytes);
                });
                res.on("error", finish);
                res.on("end", () => {
                    const text = truncated ? "" : Buffer.concat(chunks).toString("utf8");
                    let json = null;
                    try {
                        json = JSON.parse(text);
                    } catch (_error) {
                        // The caller handles malformed or truncated JSON.
                    }
                    finish(null, { statusCode, headers, text, json, truncated });
                });
            });

            signal.addEventListener("abort", cancel, { once: true });
            req.setTimeout(timeoutMs, () => {
                req.destroy(new Error("MMF request timed out."));
            });
            req.on("error", finish);
            req.end();
        });
    };
}

module.exports = { createMmfJsonTransport };
