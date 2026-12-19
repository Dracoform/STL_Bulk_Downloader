const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { spawnSync } = require("node:child_process");
const { Readable } = require("node:stream");
const { download } = require("../electron/mmf-download");
const { runOriginals, ORIGINALS_DIRECTORY } = require("../electron/mmf-originals");
const { createOriginalsOutcomes } = require("../electron/originals-outcomes");

const cookie = "PHPSESSID=fixture-originals; cf_clearance=fixture-edge";
const scope = "a".repeat(64);
const posixOnly = { skip: process.platform === "win32" };
// ZIP utilities on the current platform: native Unix paths on POSIX, the
// application-vendored Info-ZIP tools (committed under tools/) on Windows —
// so the originals suite actually executes on every CI runner instead of
// silently skipping.
const zipBin = process.platform === "win32"
    ? path.resolve(__dirname, "..", "tools", "zip.exe")
    : "/usr/bin/zip";
const unzipBin = process.platform === "win32"
    ? path.resolve(__dirname, "..", "tools", "unzip.exe")
    : "/usr/bin/unzip";
const zipTools = { skip: !fs.existsSync(zipBin) || !fs.existsSync(unzipBin) };

function fixture(t) {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "stl-originals-fixture-")));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const store = path.join(dir, ORIGINALS_DIRECTORY);
    function receipts() {
        return fs.readdirSync(store).filter((name) => name.startsWith("model-")).sort()
            .map((name) => JSON.parse(fs.readFileSync(path.join(store, name), "utf8")));
    }
    return { dir, store, receipts };
}

function reply(body, statusCode = 200, headers = {}) {
    return Object.assign(Readable.from(body ? [body] : []), { statusCode, headers });
}

function workload(responses, calls, outcomes) {
    return {
        onOutcome: (result) => outcomes.push(result),
        transfer: (options) => download(options, async (route, request) => {
            calls.push([route.label, route.target, Boolean(request.cookie)]);
            assert.ok(responses.length, "Unexpected transfer");
            return responses.shift();
        })
    };
}

function metadata(id, entries) {
    return reply(JSON.stringify({
        id, name: "Synthetic object",
        files: { items: entries.map(([filename, size, selector = filename]) => ({
            filename, size,
            download_url: `https://www.myminifactory.com/download/${id}?downloadfile=${encodeURIComponent(selector)}`
        })) }
    }));
}

test("publishes verified originals, preserves declared names, and reuses matching local bytes", zipTools, async (t) => {
        const { dir, store, receipts } = fixture(t);
    const zipSource = path.join(dir, "part.stl");
    const zip = path.join(dir, "fixture.zip");
    fs.writeFileSync(zipSource, "fixture mesh");
    assert.equal(spawnSync(zipBin, ["-q", zip, "part.stl"], { cwd: dir }).status, 0);
    const archive = fs.readFileSync(zip);
    const mesh = Buffer.from("mesh");
    const entries = [["Original | name.zip", archive.length], ["a b.stl", mesh.length], ["a_b.stl", mesh.length]];
    const signed = "https://dlcc.myminifactory.com/fixtures/generated-zips/original.zip?exp=1&sig=fixture-originals-signed";
    const calls = [], outcomes = [];
    const input = { root: dir, cookie, scope, models: ["42"] };

    assert.equal(await runOriginals(input, workload([
        metadata(42, entries), reply("", 302, { location: signed }), reply(archive), reply(mesh), reply(mesh)
    ], calls, outcomes)), true, `outcomes: ${JSON.stringify(outcomes)}`);
    assert.equal(calls.find(([label]) => label === "signed-archive")[2], false);
    assert.deepEqual(outcomes, [{ modelId: "42", status: "published" }]);
    const [receipt] = receipts();
    const object = path.join(store, receipt.directory);
    assert.equal(receipt.files[0].originalName, entries[0][0]);
    assert.equal(receipt.files[0].zipVerified, true);
    assert.equal(new Set(receipt.files.map((file) => file.file)).size, 3);
    assert.deepEqual(fs.readFileSync(path.join(object, receipt.files[0].file)), archive);
    assert.doesNotMatch(JSON.stringify(receipt), /fixture-originals|sig=|PHPSESSID/);

    calls.length = 0;
    outcomes.length = 0;
    const before = fs.readdirSync(path.join(store, ".objects"));
    assert.equal(await runOriginals(input, workload([metadata(42, entries)], calls, outcomes)), true);
    assert.equal(calls.length, 1);
    assert.deepEqual(outcomes, [{ modelId: "42", status: "reused" }]);
    assert.deepEqual(fs.readdirSync(path.join(store, ".objects")), before);

    const damaged = path.join(object, receipt.files[1].file);
    fs.writeFileSync(damaged, "oops");
    calls.length = 0;
    outcomes.length = 0;
    assert.equal(await runOriginals(input, workload([metadata(42, entries)], calls, outcomes)), false);
    assert.equal(calls.length, 1);
    assert.equal(fs.readFileSync(damaged, "utf8"), "oops");
    assert.equal(receipts().length, 1);
    assert.equal(outcomes[0].reason, "workspace-conflict");

    // A changed declaration gets a new immutable receipt. The previous
    // generation, including its conflict evidence, is left in place.
    const newEntry = [["replacement.stl", 4]];
    assert.equal(await runOriginals(input, workload([metadata(42, newEntry), reply(mesh)], [], [])), true);
    assert.equal(receipts().length, 2);
    assert.equal(fs.readFileSync(damaged, "utf8"), "oops");
});

test("a declared signed source goes directly to the asset endpoint without storing its signature", posixOnly, async (t) => {
    const { dir, store, receipts } = fixture(t);
    const input = { root: dir, cookie, scope, models: ["57"] };
    const source = (signature) => reply(JSON.stringify({
        id: 57, name: "Synthetic object",
        files: { items: [{ filename: "mesh.stl", size: 4,
            download_url: `https://dlcc.myminifactory.com/fixtures/generated-zips/original.zip?exp=1&sig=${signature}` }] }
    }));
    const calls = [];
    assert.equal(await runOriginals(input, workload([source("fixture-marker"), reply("mesh")], calls, [])), true);
    assert.deepEqual(calls.map(([label, , hasCookie]) => [label, hasCookie]), [
        ["mmf-account", true], ["signed-archive", false]
    ]);
    const [receipt] = receipts();
    const text = fs.readFileSync(path.join(store, receipt.directory, "metadata.json"), "utf8");
    assert.doesNotMatch(text, /fixture-marker|sig=/);
    const retry = [];
    assert.equal(await runOriginals(input, workload([source("different-marker")], calls, retry)), true);
    assert.deepEqual(retry, [{ modelId: "57", status: "reused" }]);
    assert.equal(calls.length, 3);
});

test("incomplete originals produce no receipt and do not consume unrelated files", posixOnly, async (t) => {
    const { dir, receipts } = fixture(t);
    const unrelated = path.join(dir, "keep.part");
    fs.writeFileSync(unrelated, "user file");
    for (const [response, reason, id] of [
        [reply("short"), "invalid-original", "42"],
        [reply("oversized asset"), "invalid-original", "43"],
        [reply("123456", 206), "transfer", "44"],
        [reply("<html>login</html>"), "invalid-original", "45"],
        [reply("abcdef"), "invalid-original", "46"]
    ]) {
        const outcomes = [];
        const filename = id === "46" ? "corrupt.zip" : "test.stl";
        const size = id === "45" ? null : 6;
        assert.equal(await runOriginals({ root: dir, cookie, scope, models: [id] }, workload([
            metadata(id, [[filename, size]]), response
        ], [], outcomes)), false);
        assert.deepEqual(outcomes, [{ modelId: id, status: "incomplete", reason }]);
        assert.deepEqual(receipts(), []);
    }
    assert.equal(fs.readFileSync(unrelated, "utf8"), "user file");
});

test("refusal or rate limits stop later models without publishing a partial model", posixOnly, async (t) => {
    const { dir, receipts } = fixture(t);
    for (const [status, reason] of [[403, "access-refused"], [429, "deferred"]]) {
        const calls = [], outcomes = [];
        assert.equal(await runOriginals({ root: dir, cookie, scope, models: ["42", "43"] }, workload([
            metadata(42, [["one.stl", 4], ["two.stl", 4]]), reply("mesh"), reply("", status)
        ], calls, outcomes)), false);
        assert.equal(calls.length, 3);
        assert.deepEqual(outcomes, [
            { modelId: "42", status: "incomplete", reason },
            { modelId: "43", status: "incomplete", reason: "not-attempted" }
        ]);
        assert.deepEqual(receipts(), []);
    }
});

test("a server cooldown survives restart and blocks transport until Retry-After expires", posixOnly, async (t) => {
    const { dir, receipts } = fixture(t);
    const input = { root: dir, cookie, scope, models: ["42"] };
    const calls = [], outcomes = [];
    let clock = 1_000_000;
    const options = { ...workload([reply("", 429, { "retry-after": "600" })], calls, outcomes), now: () => clock };
    assert.equal(await runOriginals(input, options), false);
    clock += 599_000;
    assert.equal(await runOriginals(input, options), false);
    assert.equal(calls.length, 1);
    assert.deepEqual(outcomes, [
        { modelId: "42", status: "incomplete", reason: "deferred" },
        { modelId: "42", status: "incomplete", reason: "deferred" }
    ]);
    clock += 1000;
    assert.equal(await runOriginals(input, {
        ...workload([metadata(42, [["mesh.stl", 4]]), reply("mesh")], calls, outcomes), now: () => clock
    }), true);
    assert.equal(receipts().length, 1);
});

test("the originals store refuses to adopt an unrelated directory or follow a replaced root", posixOnly, async (t) => {
    const { dir, store } = fixture(t);
    fs.mkdirSync(store, { mode: 0o700 });
    fs.writeFileSync(path.join(store, "keep.txt"), "prior files");
    const untouched = async () => assert.fail("Should stop before transport");
    await assert.rejects(runOriginals({ root: dir, cookie, scope, models: ["42"] }, { transfer: untouched }));
    assert.equal(fs.readFileSync(path.join(store, "keep.txt"), "utf8"), "prior files");
    await assert.rejects(runOriginals({ root: dir, rootIdentity: { dev: 0, ino: 0 },
        cookie, scope, models: ["42"] }, { transfer: untouched }), { reason: "workspace-conflict" });
});

test("a same-length ZIP with damaged payload fails independent CRC verification", zipTools, async (t) => {
    const { dir, receipts } = fixture(t);
    const payload = "Original synthetic zip content";
    fs.writeFileSync(path.join(dir, "part.stl"), payload);
    const zip = path.join(dir, "fixture.zip");
    assert.equal(spawnSync(zipBin, ["-q", "-0", zip, "part.stl"], { cwd: dir }).status, 0);
    const bytes = fs.readFileSync(zip);
    const offset = bytes.indexOf(payload);
    assert.ok(offset > 0);
    bytes[offset] ^= 1;
    const outcomes = [];
    assert.equal(await runOriginals({ root: dir, cookie, scope, models: ["61"] },
        workload([metadata(61, [["mesh.zip", bytes.length]]), reply(bytes)], [], outcomes)), false);
    assert.deepEqual(receipts(), []);
    assert.deepEqual(outcomes, [{ modelId: "61", status: "incomplete", reason: "invalid-original" }]);
});

test("identical declarations in different credential scopes get independent receipts", posixOnly, async (t) => {
    const { dir, receipts } = fixture(t);
    const files = [["part.stl", 4]];
    for (const identity of ["a", "b"]) {
        const outcomes = [];
        assert.equal(await runOriginals({ root: dir, cookie, scope: identity.repeat(64), models: ["62"] },
            workload([metadata(62, files), reply("mesh")], [], outcomes)), true);
        assert.equal(outcomes[0].status, "published");
    }
    assert.equal(receipts().length, 2);
    assert.notEqual(receipts()[0].directory, receipts()[1].directory);
});

test("concurrent publication never replaces a receipt or credits different bytes as reuse", posixOnly, async (t) => {
    const { dir, store, receipts } = fixture(t);
    const input = { root: dir, cookie, scope, models: ["71"] };
    // Initialize the store without publishing any model.
    await runOriginals(input, workload([reply("", 404)], [], []));
    let arrived = 0;
    let proceed;
    const barrier = new Promise((resolve) => { proceed = resolve; });
    const outcomes = [];
    const publish = (content) => runOriginals(input, {
        onOutcome: (outcome) => outcomes.push(outcome),
        transfer: (options) => download(options, async () => {
            if (options.purpose === "metadata") return metadata(71, [["mesh.stl", 4]]);
            arrived++;
            if (arrived === 2) proceed();
            await barrier;
            return reply(content);
        })
    });
    const results = await Promise.all([publish("AAAA"), publish("BBBB")]);
    assert.deepEqual(results.sort(), [false, true]);
    assert.deepEqual(outcomes.map(({ status }) => status).sort(), ["incomplete", "published"]);
    assert.equal(outcomes.find(({ status }) => status === "incomplete").reason, "workspace-conflict");
    const result = receipts();
    assert.equal(result.length, 1);
    const [receipt] = result;
    assert.ok(["AAAA", "BBBB"].includes(fs.readFileSync(path.join(store, receipt.directory, receipt.files[0].file), "utf8")));
});

test("terminal outcome handling requires valid per-model results instead of relying on exit zero", () => {
    const expected = createOriginalsOutcomes(["42", "43"]);
    expected.receive('MMF_RESULT {"modelId":"42","status":"published"}');
    assert.deepEqual(expected.finish(0).completedIds, ["42"]);
    assert.equal(expected.finish(0).success, false);
    expected.receive('MMF_RESULT {"modelId":"43","status":"reused"}');
    assert.equal(expected.finish(0).success, true);
    assert.equal(expected.finish(1).success, false);
    expected.receive('MMF_RESULT {"modelId":"42","status":"published"}');
    assert.deepEqual(expected.finish(0), { outcomes: [], completedIds: [], success: false });
});
