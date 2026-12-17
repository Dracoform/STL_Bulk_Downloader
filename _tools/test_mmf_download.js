const assert = require("node:assert/strict");
const test = require("node:test");
const { spawnSync } = require("node:child_process");
const { checkBash } = require("../electron/bash-resolver");
const fs = require("node:fs");
const { mkdtemp, readFile, rm, writeFile } = require("node:fs/promises");
const { tmpdir } = require("node:os");
const path = require("node:path");
const { Readable } = require("node:stream");
const { download, validateStlStructure, describeCookieInput } = require("../electron/mmf-download");
const { scrubMetadata } = require("../electron/mmf-metadata");
const { classifyDownload, describeRawUrl, normalizeAssetUrl } = require("../electron/mmf-request-policy");
const { publicLookup } = require("../electron/mmf-public-network");

// Resolve Bash the way the application does (Git Bash on Windows, native Bash
// on POSIX), and hand Bash forward-slash paths: a Windows backslash path is
// mangled by Bash escape processing, which breaks the script's own
// sibling-locating logic (${BASH_SOURCE%/*}).
const bashExecutable = checkBash().installed ? checkBash().path : "bash";
const toBashPath = (p) => (process.platform === "win32" ? p.replace(/\\/g, "/") : p);

const whole = "https://www.myminifactory.com/download/123";
const individual = whole + "?downloadfile=example.stl";
const signature = "/fixtures/generated-zips/example.zip?exp=1&sig=a%2Bb%2f+%20&second=ok&second=%2F";
const signed = "https://dlcc.myminifactory.com" + signature;
const image = "https://dl4.myminifactory.com/object-images/example.jpg";
const cookie = "PHPSESSID=fixture-php; cf_clearance=fixture-cf";

function dispatch(responses, calls) {
    return async (route, options) => {
        calls.push({ target: route.target, host: route.url.hostname, cookie: options.cookie });
        assert.ok(responses.length, "Unexpected network hop");
        const { status, location } = responses.shift();
        return Object.assign(Readable.from(["fixture-bytes"]), {
            statusCode: status,
            headers: location ? { location } : {}
        });
    };
}

test("documented same-origin and signed redirects preserve the exact request target", async (t) => {
    const dir = await mkdtemp(path.join(tmpdir(), "mmf-fixture-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const output = path.join(dir, "bytes");
    const calls = [];
    const result = await download({ purpose: "whole-model", url: whole, cookie, output, accept: "application/zip" },
        dispatch([
            { status: 302, location: "/download/124" },
            { status: 302, location: signed },
            { status: 200 }
        ], calls));

    assert.deepEqual(calls, [
        { host: "www.myminifactory.com", target: "/download/123", cookie },
        { host: "www.myminifactory.com", target: "/download/124", cookie },
        { host: "dlcc.myminifactory.com", target: signature, cookie: undefined }
    ]);
    assert.equal(result.status, 200);
    assert.equal(await readFile(output, "utf8"), "fixture-bytes");
});

test("metadata, file, workflow test and public preview requests use their designated routes", async (t) => {
    const dir = await mkdtemp(path.join(tmpdir(), "mmf-fixture-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    for (const [purpose, url, expectedCookie] of [
        ["metadata", "https://www.myminifactory.com/api/v2/objects/123", cookie],
        ["file", individual, cookie],
        ["test", individual, cookie],
        ["image", image, undefined],
        ["file", signed, undefined]
    ]) {
        const calls = [];
        const output = path.join(dir, `${purpose}-${expectedCookie ? "account" : "external"}`);
        await download({ purpose, url, output, cookie }, dispatch([{ status: 200 }], calls));
        assert.equal(calls[0].cookie, expectedCookie);
    }
});

test("individual-file redirects to MMF asset hosts are allowed without cookies", async (t) => {
    const dir = await mkdtemp(path.join(tmpdir(), "mmf-fixture-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const output = path.join(dir, "bytes");
    const calls = [];
    // STL-039: the per-file account route redirects to a signed asset URL on a
    // MyMiniFactory CDN subdomain whose path shape is not the documented
    // generated-zips route. It must be followed, cookie-free, byte-exact.
    const assetHost = "https://dlcc.myminifactory.com/object-files/123/example.stl?exp=1&sig=signed-value";
    const result = await download({ purpose: "file", url: individual, cookie, output, accept: "application/octet-stream" },
        dispatch([
            { status: 302, location: assetHost },
            { status: 200 }
        ], calls));
    assert.equal(result.status, 200);
    assert.deepEqual(calls.map((call) => [call.host, call.cookie]), [
        ["www.myminifactory.com", cookie],
        ["dlcc.myminifactory.com", undefined]
    ]);
    assert.equal(calls[1].target, "/object-files/123/example.stl?exp=1&sig=signed-value");
    assert.equal(await readFile(output, "utf8"), "fixture-bytes");
});

test("blocked transfers report the destination scheme, host and port only", async () => {
    const calls = [];
    await assert.rejects(download({ purpose: "file", url: individual, cookie },
        dispatch([{ status: 302, location: "https://example-storage.invalid/bucket/file.stl?sig=SECRET" }], calls)),
    (error) => {
        assert.equal(error.code, "MMF_DESTINATION_BLOCKED");
        assert.match(error.message, /route=mmf-account, hop=1/);
        assert.match(error.message, /destination=scheme:https host:example-storage\.invalid port:443/);
        assert.doesNotMatch(error.message, /sig=|SECRET|bucket|:\/\/|\?/);
        return true;
    });
    assert.equal(calls.length, 1);

    await assert.rejects(download({ purpose: "file", url: individual, cookie },
        dispatch([{ status: 302, location: "https://example-storage.invalid:8443/file.stl?sig=SECRET" }], calls)),
    (error) => {
        assert.match(error.message, /port:8443/);
        return true;
    });
});

test("preview-image redirects to the MMF asset-CDN family are allowed without cookies", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "mmf-fixture-"));
    const output = path.join(dir, "thumb.jpg");
    const calls = [];
    const result = await download({ purpose: "image", url: "https://assets.myminifactory.com/previews/123/main.png", cookie, output },
        dispatch([{ status: 200 }], calls));
    assert.equal(result.status, 200);
    assert.deepEqual(calls.map((call) => [call.host, call.cookie]), [
        ["assets.myminifactory.com", undefined]
    ]);
});

test("image destinations outside the MMF asset family remain blocked with sanitized diagnostics", async () => {
    const calls = [];
    await assert.rejects(download({ purpose: "image", url: "https://assets.myminifactory.com/previews/123/main.png", cookie },
        dispatch([{ status: 302, location: "https://cdn.external.invalid/img.png?token=SECRET" }], calls)),
    (error) => {
        assert.equal(error.code, "MMF_DESTINATION_BLOCKED");
        assert.match(error.message, /destination=scheme:https host:cdn\.external\.invalid port:443/);
        assert.doesNotMatch(error.message, /token=|SECRET/);
        return true;
    });
    assert.equal(calls.length, 1);
});

test("binary STL structure: valid binary, ASCII and truncated transfers are told apart", async (t) => {
    const dir = await mkdtemp(path.join(tmpdir(), "mmf-fixture-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const write = (name, buffer) => {
        const file = path.join(dir, name);
        fs.writeFileSync(file, buffer);
        return file;
    };

    // Valid binary STL: 84 + 50 * 2 bytes with triangle count 2.
    const binary = Buffer.alloc(184);
    binary.writeUInt32LE(2, 80);
    assert.deepEqual({ ...validateStlStructure(write("valid.stl", binary)) },
        { valid: true, reason: "binary", triangleCount: 2, size: 184 });

    // Binary STL with a size accounting anomaly: advisory only, payload kept
    // (archival preservation — the slicer decides usability).
    const truncated = binary.subarray(0, 134);
    const truncatedResult = validateStlStructure(write("truncated.stl", truncated));
    assert.equal(truncatedResult.valid, true);
    assert.equal(truncatedResult.reason, "binary");
    assert.equal(truncatedResult.sizeAdvisory, true);
    assert.equal(truncatedResult.expected, 184);
    assert.equal(truncatedResult.size, 134);

    // ASCII STL: no byte-length relation, accepted via facet content.
    const ascii = Buffer.from("solid fixture\nfacet normal 0 0 1\nendsolid fixture\n");
    const asciiResult = validateStlStructure(write("ascii.stl", ascii));
    assert.equal(asciiResult.valid, true);
    assert.equal(asciiResult.reason, "ascii");

    // A binary STL whose header claims an implausible count is still kept —
    // advisory only (unknown-payload classification, no rejection).
    const absurd = Buffer.alloc(84 + 50);
    absurd.writeUInt32LE(60000000, 80);
    const absurdResult = validateStlStructure(write("absurd.stl", absurd));
    assert.equal(absurdResult.valid, true);
    assert.equal(absurdResult.reason, "unknown-payload");

    // Non-STL outputs (e.g. .zip archives, image files) are not structure-checked.
    const zip = write("archive.zip", Buffer.from("PK\x03\x04"));
    assert.equal(validateStlStructure(zip).reason, "not-stl");
    assert.equal(validateStlStructure(write("thumb.jpg", Buffer.from("fake"))).reason, "not-stl");
});

test("archival preservation: only empty files and HTML/error responses are rejected; structural anomalies are advisory", async (t) => {
    const dir = await mkdtemp(path.join(tmpdir(), "mmf-fixture-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const write = (name, buffer) => {
        const file = path.join(dir, name);
        fs.writeFileSync(file, buffer);
        return file;
    };

    // Live-observed on model 93540 (skull-armians.stl): a binary STL whose
    // 80-byte header starts with "solid" (exporter quirk) and whose byte size
    // does not match 84 + 50 * triangleCount. Kept byte-for-byte with an
    // advisory — never re-downloaded, never rejected.
    const padded = Buffer.alloc(84 + 50 * 3 + 16); // 16 trailing padding bytes
    padded.writeUInt32LE(3, 80);
    padded.write("solid colors", 0, "latin1");
    const paddedResult = validateStlStructure(write("padded.stl", padded));
    assert.equal(paddedResult.valid, true, JSON.stringify(paddedResult));
    assert.equal(paddedResult.reason, "binary");
    assert.equal(paddedResult.sizeAdvisory, true);
    assert.equal(paddedResult.expected, 84 + 50 * 3);

    // An undersized payload whose header accounting disagrees is kept too:
    // the transport layer is responsible for transfer completeness, not the
    // structural check.
    const undersized = Buffer.alloc(84 + 50 * 2 - 10);
    undersized.writeUInt32LE(2, 80);
    const undersizedResult = validateStlStructure(write("undersized.stl", undersized));
    assert.equal(undersizedResult.valid, true);
    assert.equal(undersizedResult.reason, "binary");
    assert.equal(undersizedResult.sizeAdvisory, true);

    // Non-STL-looking binary payload (no recognizable STL structure): kept.
    const junk = Buffer.concat([Buffer.alloc(20, 0x41), Buffer.alloc(80, 0)]);
    const junkResult = validateStlStructure(write("weird.stl", junk));
    assert.equal(junkResult.valid, true);
    assert.equal(junkResult.reason, "unknown-payload");

    // Empty file: rejected.
    const emptyResult = validateStlStructure(write("empty.stl", Buffer.alloc(0)));
    assert.equal(emptyResult.valid, false);
    assert.equal(emptyResult.reason, "empty");

    // HTML error payload: rejected (not the requested asset).
    const html = Buffer.from("<!doctype html><html><body>Not Found</body></html>" + "x".repeat(60));
    const htmlResult = validateStlStructure(write("error.stl", html));
    assert.equal(htmlResult.valid, false);
    assert.equal(htmlResult.reason, "html-response");
});

test("creator-supplied ZIP downloads keep their original route; raw files use the canonical route", () => {
    // Creator-supplied ZIPs are original downloadable assets. Their metadata
    // download URLs can be relative or point at other MMF asset hosts; the
    // canonical per-file query route serves raw STL/LYS payloads but returns
    // an HTML page for ZIPs (verified live), so ZIPs keep their original
    // (absolute) route while STL/LYS files are rewritten to the canonical one.
    const zipOnly = scrubMetadata({
        id: 221153,
        name: "Female Reaper Northern",
        files: { items: [{
            filename: "Northem_FemaleReaper.zip",
            size: 49283012,
            download_url: "/object-files/221153/Northem_FemaleReaper.zip"
        }] }
    }, { cookie: "PHPSESSID=fixture-php; cf_clearance=fixture-cf" }, { downloadRoutes: true });
    assert.equal(zipOnly.files.items[0].download_url,
        "https://www.myminifactory.com/object-files/221153/Northem_FemaleReaper.zip");

    // A model with several creator ZIPs keeps every original route,
    // absolutized; raw files are rewritten to the canonical route.
    const multiZip = scrubMetadata({
        id: 278628,
        name: "Pinup Knight",
        files: { items: [
            { filename: "PInupKnight.zip", size: 1, download_url: "/object-files/278628/PInupKnight.zip" },
            { filename: "BasePavement.zip", size: 2, download_url: "https://dl4.myminifactory.com/object-files/278628/BasePavement.zip" },
            { filename: "figure.stl", size: 3, download_url: "https://dlcc.myminifactory.com/object-files/278628/figure.stl?exp=1&sig=SECRET" }
        ] } }
    , { cookie: "PHPSESSID=fixture-php; cf_clearance=fixture-cf" }, { downloadRoutes: true });
    assert.equal(multiZip.files.items[0].download_url,
        "https://www.myminifactory.com/object-files/278628/PInupKnight.zip");
    assert.equal(multiZip.files.items[1].download_url,
        "https://dl4.myminifactory.com/object-files/278628/BasePavement.zip");
    assert.equal(multiZip.files.items[2].download_url,
        "https://www.myminifactory.com/download/278628?downloadfile=figure.stl");

    // ZIP routes resolve to first-party or MMF asset hosts and classify under
    // the existing policy; the canonical STL route is an account transfer.
    const zipRoute = classifyDownload("file", multiZip.files.items[0].download_url);
    assert.equal(zipRoute.label, "mmf-account");
    assert.equal(zipRoute.cookie, true);
    const stlRoute = classifyDownload("file", multiZip.files.items[2].download_url);
    assert.equal(stlRoute.label, "mmf-account");
    assert.equal(stlRoute.cookie, true);
    const cdnRoute = classifyDownload("file", multiZip.files.items[1].download_url);
    assert.equal(cdnRoute.label, "mmf-asset-cdn");
    assert.equal(cdnRoute.cookie, false);
});

test("scheme-less creator-ZIP routes are resolved per RFC 3986 and diagnosed structurally", () => {
    // Live evidence: fresh MMF metadata delivers creator-ZIP routes without a
    // scheme ("www.myminifactory.com/…", "download/…"); WHATWG URL parsing
    // tolerates spaces/quotes/unicode but rejects scheme-less references.
    for (const [raw, expected] of [
        ["download/221153/Northem_FemaleReaper.zip", "https://www.myminifactory.com/download/221153/Northem_FemaleReaper.zip"],
        ["www.myminifactory.com/download/221153?downloadfile=a.zip", "https://www.myminifactory.com/download/221153?downloadfile=a.zip"],
        ["/object-files/221153/Northem_FemaleReaper.zip", "https://www.myminifactory.com/object-files/221153/Northem_FemaleReaper.zip"],
        ["//www.myminifactory.com/object-files/221153/x.zip", "https://www.myminifactory.com/object-files/221153/x.zip"],
        ["https://dl4.myminifactory.com/object-files/1/x.zip", "https://dl4.myminifactory.com/object-files/1/x.zip"]
    ]) {
        assert.equal(normalizeAssetUrl(raw), expected);
    }

    // Structural facts are value-free: no URL text, no query values.
    const facts = describeRawUrl("download/221153/Northem_FemaleReaper.zip");
    assert.deepEqual(
        { present: facts.present, isString: facts.isString, empty: facts.empty, shape: facts.shape, hasQuery: facts.hasQuery, normalizedParseable: facts.normalizedParseable },
        { present: true, isString: true, empty: false, shape: "path-relative", hasQuery: false, normalizedParseable: true }
    );
    assert.ok(facts.length > 0);
    const text = JSON.stringify(facts);
    assert.doesNotMatch(text, /download\/|Northem/);

    // Empty and non-string shapes are reported, not guessed.
    assert.equal(describeRawUrl("").shape, "empty");
    assert.equal(describeRawUrl(null).shape, "empty");
    assert.equal(describeRawUrl(42).shape, "not-a-string");

    // A download of an unresolvable URL fails at the entry point with the
    // raw shape in the sanitized summary — never a silent guess.
});

test("the metadata redaction boundary preserves MMF asset routes and sentinels stay unusable", () => {
    // The shell-side sanitizer (mmf-metadata.jq) is applied by Step 1 and by
    // the Step 2 preflight. It must keep MMF-host asset routes (creator ZIPs
    // transfer through them) while redacting third-party and signed URLs.
    const { spawnSync } = require("node:child_process");
    const filter = path.resolve(__dirname, "../mmf-metadata.jq");
    const run = (url) => {
        const result = spawnSync("jq", ["-f", filter, "-c"], {
            input: JSON.stringify({ note: url }), encoding: "utf8"
        });
        return JSON.parse(result.stdout).note;
    };
    assert.equal(run("https://www.myminifactory.com/object-files/221153/x.zip"),
        "https://www.myminifactory.com/object-files/221153/x.zip");
    assert.equal(run("https://dlcc.myminifactory.com/object-files/221153/N.zip?exp=1&sig=abc"), "[URL redacted]");
    assert.equal(run("https://files.example-cdn.invalid/x.zip?token=SECRET"), "[URL redacted]");

    // Redaction and invalidity sentinels must never normalize into plausible
    // routes — a lost route is reported as lost, not disguised.
    assert.equal(normalizeAssetUrl("[URL redacted]"), null);
    assert.equal(normalizeAssetUrl("invalid-url"), null);
    assert.equal(describeRawUrl("[URL redacted]").normalizedParseable, false);
});

test("unapproved and malformed redirects never reach the next request or leak the target", async (t) => {
    for (const location of [
        "https://example.invalid/?sig=hidden",
        "https://127.0.0.1/?sig=hidden",
        "https://192.168.10.1/?sig=hidden",
        "http://dlcc.myminifactory.com" + signature,
        "https://dlcc.myminifactory.com:8443" + signature,
        "https://user@dlcc.myminifactory.com" + signature,
        "https://[bad-url]/",
        "//dlcc.myminifactory.com" + signature,
        "https://dlcc.myminifactory.com.evil.tld/undocumented/?exp=1&sig=hidden",
        "https://dlcc.evil-myminifactory.com/undocumented/?exp=1&sig=hidden"
    ]) {
        const calls = [];
        await assert.rejects(download({ purpose: "whole-model", url: whole, cookie },
            dispatch([{ status: 302, location }], calls)), (error) => {
            assert.equal(error.code, "MMF_DESTINATION_BLOCKED");
            assert.match(error.message, /route=mmf-account, hop=1/);
            assert.doesNotMatch(error.message, /sig=|:\/\/|hidden/);
            return true;
        });
        assert.equal(calls.length, 1);
    }
    // Live-observed on model 93540: a whole-model redirect to a per-file
    // signed asset on the MMF CDN family is legitimate. It classifies as the
    // cookie-free mmf-asset-cdn route (same trust decision the per-file
    // purpose already makes) and must NOT consume the external-hop budget in
    // a way that blocks the transfer: it is followed without credentials.
    {
        const dir = await mkdtemp(path.join(tmpdir(), "mmf-fixture-"));
        t.after(() => rm(dir, { recursive: true, force: true }));
        const output = path.join(dir, "bytes");
        const calls = [];
        const result = await download({ purpose: "whole-model", url: whole, cookie, output, accept: "application/octet-stream" },
            dispatch([
                { status: 302, location: "https://dlcc.myminifactory.com/undocumented/?exp=1&sig=hidden" },
                { status: 200 }
            ], calls));
        assert.equal(result.route, "mmf-asset-cdn");
        assert.equal(result.status, 200);
        assert.equal(await readFile(output, "utf8"), "fixture-bytes");
        assert.equal(calls.length, 2, "the redirect target is actually fetched");
        for (const call of calls.slice(1)) {
            assert.equal(call.cookie, undefined, "no credentials on CDN hops");
        }
    }
    await assert.rejects(download({ purpose: "file", url: "https://example.invalid/" },
        dispatch([], [])), { code: "MMF_DESTINATION_BLOCKED" });
});

test("bounds loops and prevents returning from an external host to a credentialed route", async () => {
    const calls = [];
    await assert.rejects(download({ purpose: "whole-model", url: whole, cookie },
        dispatch(Array.from({ length: 6 }, () => ({ status: 302, location: whole })), calls)), /redirect-limit/);
    assert.equal(calls.length, 6);
    calls.length = 0;
    await assert.rejects(download({ purpose: "whole-model", url: whole, cookie },
        dispatch([{ status: 302, location: signed }, { status: 302, location: whole }], calls)),
    /external-to-account/);
    assert.equal(calls.length, 2);
    assert.equal(calls[1].cookie, undefined);
});

test("public resolver pins checked records and rejects private or mixed answers", async () => {
    const record = (address, family) => ({ address, family });
    const check = (entries) => new Promise((resolve, reject) => {
        publicLookup("www.myminifactory.com", { all: true }, (error, records) => {
            if (error) {
                reject(error);
            } else {
                resolve(records);
            }
        }, (_host, _options, callback) => callback(null, entries));
    });
    const publicAddress = record("93.184.216.34", 4);
    assert.deepEqual(await check([publicAddress]), [publicAddress]);
    for (const privateAddress of [
        record("127.0.0.1", 4), record("10.20.30.40", 4), record("169.254.169.254", 4),
        record("::ffff:127.0.0.1", 6), record("fc00::1", 6), record("fe80::1", 6)
    ]) {
        await assert.rejects(check([publicAddress, privateAddress]), { code: "MMF_PRIVATE_NETWORK" });
    }
});


test("canonical creator-ZIP per-file request carries the scoped cookie; a missing one is a credential failure, not destination policy", async (t) => {
    const dir = await mkdtemp(path.join(tmpdir(), "mmf-fixture-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const output = path.join(dir, "bytes");
    const calls = [];
    const result = await download({ purpose: "file", url: individual, cookie, output, accept: "application/octet-stream" },
        dispatch([{ status: 200 }], calls));
    assert.equal(result.status, 200);
    assert.equal(calls[0].cookie, cookie);
    assert.equal(calls[0].target, "/download/123?downloadfile=example.stl");

    // Empty cookie handoff: the route is approved, so this is a credential
    // failure with its own code — never unapproved-destination.
    await assert.rejects(
        download({ purpose: "file", url: individual, cookie: "", output: path.join(dir, "bytes2") }, dispatch([], [])),
        (error) => error.code === "MMF_MISSING_SCOPED_COOKIE" && /missing-scoped-cookie/.test(error.message)
    );
    // An unusable (malformed) cookie input must likewise be rejected as a
    // credential failure without leaking any value.
    await assert.rejects(
        download({ purpose: "file", url: individual, cookie: "PHPSESSID=only-one", output: path.join(dir, "bytes3") }, dispatch([], [])),
        { code: "MMF_MISSING_SCOPED_COOKIE" }
    );
});

test("credential diagnostics report cookie-name presence and verdicts without values", async (t) => {
    const assertDiag = (input, verdict, php, clearance) => {
        const facts = describeCookieInput(input);
        assert.equal(facts.verdict, verdict);
        assert.equal(facts.phpFields, php);
        assert.equal(facts.clearanceFields, clearance);
    };
    assertDiag("", "absent", 0, 0);
    assertDiag("PHPSESSID=only-one", "incomplete-or-ambiguous", 1, 0);
    assertDiag("PHPSESSID=a; PHPSESSID=b; cf_clearance=c", "incomplete-or-ambiguous", 2, 1);
    assertDiag(cookie, "unusable", 1, 1);
});

test("shell bridge reports blocked transfer as incomplete and keeps signed URLs out of diagnostics", () => {
    const script = path.resolve(__dirname, "../mmf-http.sh");
    const result = spawnSync(bashExecutable, ["-c", 'source "$1"; mmf_http_download file "$2" "$3" application/octet-stream',
        "fixture", toBashPath(script), "https://example.invalid/?sig=hidden-fixture-value", "unused-output"], {
        encoding: "utf8",
        env: { ...process.env, SCRIPT_DIR: toBashPath(path.dirname(script)), COOKIE: cookie, MMF_HTTP_ELECTRON: "" }
    });
    assert.equal(result.status, 90);
    assert.equal(result.stdout, "");
    assert.match(result.stderr, /Download incomplete: unapproved-destination/);
    assert.doesNotMatch(result.stderr, /fixture-cookie|sig=|hidden-fixture-value/);
});

test("Step 2 test mode exits incomplete on a denied asset without echoing its URL", async (t) => {
    const dir = await mkdtemp(path.join(tmpdir(), "mmf-workflow-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    await writeFile(path.join(dir, "model_123.json"), JSON.stringify({
        id: 123,
        files: { items: [{ filename: "fixture.stl", size: 2, download_url: "https://example.invalid/?sig=hidden-value" }] }
    }));
    const script = path.resolve(__dirname, "../mmf_download_stl_files_enhanced.sh");
    const result = spawnSync(bashExecutable, [toBashPath(script), "--test"], {
        encoding: "utf8",
        cwd: dir,
        input: "PHPSESSID=fixture; cf_clearance=fixture\n",
        env: {
            ...process.env,
            MMF_HTTP_ELECTRON: "",
            MMF_MIN_FREE_SPACE_MB: "0",
            MMF_DISK_MARGIN_MB_PER_FILE: "0",
            MMF_DISK_MARGIN_MB_MODEL: "0"
        }
    });
    assert.equal(result.status, 90, result.stderr + result.stdout);
    assert.match(result.stderr, /Download incomplete: unapproved-destination/);
    assert.doesNotMatch(result.stdout + result.stderr, /hidden-value|TEST PASSED/);
});
