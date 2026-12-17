const assert = require("node:assert/strict");
const test = require("node:test");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync, spawn } = require("node:child_process");

// End-to-end regression suite for "Check existing models for updates":
// unchanged / added / replaced / renamed / removed assets, failed updates,
// interrupted updates and zero-transfer subsequent runs — all exercised
// through the REAL Step-2 pipeline with an offline worker, asserting that
// only changed assets transfer, the previous archive version is preserved in
// _versions, removed assets are kept, and a failed or interrupted update
// leaves the previous working archive and metadata intact.
const TEST_PATH = process.platform === "win32" ? process.env.PATH : "/home/hermy/.local/bin:/usr/bin:/bin";
const REPO = path.resolve(__dirname, "..");
const BASH = process.platform === "win32" ? "bash" : "/bin/bash";
const STEP2 = path.join(REPO, "mmf_download_stl_files_enhanced.sh");
const MODEL_ID = 102539;
const CREATOR = "Northern Miniatures";
const MODEL_NAME = "Update Check";

function toBashPath(p) {
    if (process.platform !== "win32") return p;
    let posix = p.replace(/\\/g, "/");
    if (/^([A-Za-z]):/.test(posix)) posix = `/${posix[0].toLowerCase()}${posix.slice(2)}`;
    return posix;
}

function bash(args, { cwd, env = {}, input = "" } = {}) {
    return spawnSync(BASH, args.map(toBashPath), {
        cwd,
        env: { ...process.env, PATH: TEST_PATH, ...env },
        encoding: "utf8",
        input,
        maxBuffer: 32 * 1024 * 1024
    });
}

function unzip(unzipBin, args, extra = {}) {
    return spawnSync(unzipBin, args, { encoding: "utf8", env: { ...process.env, PATH: TEST_PATH }, ...extra });
}

const item = (over = {}) => ({
    id: over.id, filename: over.filename,
    created_at: over.created_at,
    size: over.size,
    download_url: over.url
});

function metadata(files) {
    return {
        id: MODEL_ID, name: MODEL_NAME, is_bought: true,
        creator: { id: 9, name: CREATOR },
        files: {
            items: files.map((f) => ({
                id: f.id, filename: f.filename, created_at: f.created_at,
                size: f.size,
                // Accept both raw fixture shapes and already-mapped item()
                // outputs (whose route lives under download_url).
                download_url: f.download_url !== undefined ? f.download_url : f.url
            }))
        }
    };
}

const URL_FOR = (name) => `https://www.myminifactory.com/download/${MODEL_ID}?downloadfile=${name}`;
const payloadFor = (url) => `PAYLOAD[${url}]`;

// Builds the fixture: archived metadata + fresh sidecar + a prebuilt valid
// model archive with the given entries, exactly like a previously completed
// Step-1 + Step-2 run (STL/<Model_Name>.zip in the hierarchical layout).
function makeFixture(t, { archivedFiles, freshFiles }) {
    const workspace = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "mmf-update-check-")));
    t.after(() => fs.rmSync(workspace, { recursive: true, force: true }));

    fs.mkdirSync(path.join(workspace, "_metadata"), { recursive: true });
    fs.writeFileSync(path.join(workspace, "_metadata", `model_${MODEL_ID}.json`), JSON.stringify(metadata(archivedFiles)));
    fs.writeFileSync(path.join(workspace, "_metadata", `model_${MODEL_ID}.fresh.json`), JSON.stringify(metadata(freshFiles)));

    const modelDir = path.join(workspace, CREATOR, MODEL_NAME);
    const stlDir = path.join(modelDir, "STL");
    fs.mkdirSync(stlDir, { recursive: true });
    fs.writeFileSync(path.join(modelDir, `model_${MODEL_ID}.json`), JSON.stringify(metadata(archivedFiles)));

    const archive = path.join(stlDir, `${MODEL_NAME.replace(/\s+/g, "_")}.zip`);
    const build = path.join(stlDir, ".build");
    fs.mkdirSync(build, { recursive: true });
    const entries = archivedFiles.map((f) => f.filename);
    const zipBin = process.platform === "win32" ? path.join(REPO, "tools", "zip.exe") : "zip";
    for (const name of entries) {
        fs.writeFileSync(path.join(build, name), payloadFor(URL_FOR(name)), { mode: 0o600 });
    }
    const built = spawnSync(zipBin, ["-j", "-q", archive, ...entries], { cwd: build, encoding: "utf8", env: { ...process.env, PATH: TEST_PATH } });
    assert.equal(built.status, 0, `fixture archive build failed: ${built.stderr}`);
    fs.rmSync(build, { recursive: true, force: true });

    // Offline worker: serves each route a deterministic payload, records
    // every requested route, and honours the suite's failure/slow controls.
    const calls = path.join(workspace, "calls");
    const worker = path.join(workspace, "worker.js");
    fs.writeFileSync(worker, `#!${process.execPath}
const fs = require("node:fs");
const failUrls = (process.env.MMF_TEST_FAIL_URLS || "").split(",").filter(Boolean);
const slowUrls = (process.env.MMF_TEST_SLOW_URLS || "").split(",").filter(Boolean);
const input = fs.readFileSync(0, "utf8");
const [url, cookie] = input.split("\\0");
if (!/^https:\\/\\/www\\.myminifactory\\.com\\/download\\//.test(url)) process.exit(90);
if (!/^PHPSESSID=fixture-php; cf_clearance=fixture-edge/.test(cookie || "")) process.exit(91);
fs.appendFileSync(process.env.MMF_TEST_CALLS, url + "\\n", { mode: 0o600 });
if (failUrls.includes(url)) { fs.writeFileSync(process.argv[4], "HTTP 500 INTERNAL ERROR"); process.exit(1); }
if (slowUrls.includes(url)) { fs.writeFileSync(process.argv[4], ${JSON.stringify("PAYLOAD[SLOW]")}); require("node:child_process").execSync(process.env.MMF_TEST_SLEEP_CMD || "sleep 5"); }
fs.writeFileSync(process.argv[4], "PAYLOAD[" + url + "]", { mode: 0o600 });
console.log("200");
`, { mode: 0o700 });

    return { workspace, modelDir, stlDir, archive, calls, worker };
}

const { buildWorkflowEnvironment } = require(path.join(REPO, "electron", "workflow-environment.js"));

// The PRODUCT environment goes through the real Electron step-environment
// builder — exactly the path the packaged app takes — so a variable missing
// from a step's allowlist is caught here instead of only in live testing
// (the alpha.32 regression). Only the suite's worker-control knobs are
// appended afterwards: they are not product variables and must never weaken
// the production filter.
function pipelineEnv(step, configured, testControls = {}) {
    return {
        ...buildWorkflowEnvironment(step, process.env, configured, process.platform),
        ...testControls
    };
}

function step2Configured(fixture, { checkUpdates = "1" } = {}) {
    return {
        PATH: process.env.PATH,
        MMF_HTTP_ELECTRON: fixture.worker,
        MMF_EMIT_PROGRESS: "1",
        MMF_STL_FILE_DELAY_SEC: "0",
        MMF_IMAGE_DELAY_SEC: "0",
        MMF_MIN_FREE_SPACE_GB: "0",
        MMF_ARCHIVE_MODE: "0",
        MMF_CHECK_UPDATES: checkUpdates
    };
}

// Not product variables: offline-worker controls and debug-only pipeline
// overrides the GUI never configures.
function step2TestControls(fixture) {
    return {
        HOME: fixture.workspace,
        MMF_WHOLE_MODEL_ROUTE: "0",
        MMF_DISK_MARGIN_MB_PER_FILE: "0",
        MMF_DISK_MARGIN_MB_MODEL: "0",
        MMF_TEST_CALLS: fixture.calls
    };
}

function runStep2(fixture, extraEnv = {}) {
    return bash([STEP2], {
        cwd: fixture.workspace,
        env: {
            ...pipelineEnv("step2-full", step2Configured(fixture), step2TestControls(fixture)),
            ...extraEnv
        },
        input: "PHPSESSID=fixture-php; cf_clearance=fixture-edge\n"
    });
}

function readCalls(calls) {
    if (!fs.existsSync(calls)) return [];
    return fs.readFileSync(calls, "utf8").split("\n").filter(Boolean);
}

function archiveEntries(fixture) {
    const unzipBin = process.platform === "win32" ? path.join(REPO, "tools", "unzip.exe") : "unzip";
    const listing = unzip(unzipBin, ["-Z1", fixture.archive]);
    assert.equal(listing.status, 0, listing.stderr);
    return listing.stdout.split("\n").map((s) => s.replace(/\r$/, "")).filter(Boolean);
}

function entryContent(fixture, name) {
    const unzipBin = process.platform === "win32" ? path.join(REPO, "tools", "unzip.exe") : "unzip";
    const out = unzip(unzipBin, ["-p", fixture.archive, name]);
    assert.equal(out.status, 0, `entry ${name} missing from the archive: ${out.stderr}`);
    return out.stdout;
}

function currentArchivePath(fixture) {
    // While a run is in flight (or left interrupted), the model dir lives in
    // .mmf_staging/<id>; after a successful run it is back at its final
    // place. Return wherever the archive currently is.
    if (fs.existsSync(fixture.archive)) return fixture.archive;
    const staged = path.join(fixture.workspace, ".mmf_staging", String(MODEL_ID), "STL", path.basename(fixture.archive));
    if (fs.existsSync(staged)) return staged;
    return fixture.archive;
}

function archiveBytes(fixture) {
    return fs.readFileSync(currentArchivePath(fixture));
}

function versionsSnapshots(fixture) {
    const dir = path.join(path.dirname(currentArchivePath(fixture)), "_versions");
    if (!fs.existsSync(dir)) return [];
    return fs.readdirSync(dir).filter((f) => f.endsWith(".zip"));
}

function readArchivedMeta(workspace) {
    return JSON.parse(fs.readFileSync(path.join(workspace, "_metadata", `model_${MODEL_ID}.json`), "utf8"));
}

const UNCHANGED_FILES = [
    { id: 1, filename: "a.stl", created_at: "2024-01-01T00:00:00Z", size: 14, url: URL_FOR("a.stl") },
    { id: 2, filename: "b.stl", created_at: "2024-01-01T00:00:00Z", size: 14, url: URL_FOR("b.stl") }
];

test("unchanged model: zero transfers, archive untouched, fresh metadata committed", (t) => {
    const jqReady = bash(["-c", "command -v jq"]).status === 0;
    if (!jqReady) t.skip("requires native jq");
    const fixture = makeFixture(t, { archivedFiles: UNCHANGED_FILES, freshFiles: UNCHANGED_FILES });
    const archiveBefore = fs.readFileSync(fixture.archive);

    const run = runStep2(fixture);
    assert.equal(run.status, 0, run.stdout + run.stderr);
    assert.deepEqual(readCalls(fixture.calls), [], "an unchanged model must not transfer anything");
    assert.equal(Buffer.compare(archiveBefore, fs.readFileSync(fixture.archive)), 0, "the archive must be untouched");
    assert.deepEqual(readArchivedMeta(fixture.workspace).files.items, metadata(UNCHANGED_FILES).files.items, "the fresh metadata must be committed");
    assert.equal(fs.existsSync(path.join(fixture.workspace, "_metadata", `model_${MODEL_ID}.fresh.json`)), false, "the .fresh side file is consumed on commit");
    assert.match(run.stdout, /unchanged: 1/);
    assert.match(run.stdout, /all 2 asset\(s\) reused without transfers/);
});

test("added asset: only the new asset transfers and the archive gains its entry", (t) => {
    const jqReady = bash(["-c", "command -v jq"]).status === 0;
    if (!jqReady) t.skip("requires native jq");
    const freshFiles = [...UNCHANGED_FILES, { id: 3, filename: "c.stl", created_at: "2026-01-01T00:00:00Z", size: 100, url: URL_FOR("c.stl") }];
    const fixture = makeFixture(t, { archivedFiles: UNCHANGED_FILES, freshFiles });

    const run = runStep2(fixture);
    assert.equal(run.status, 0, run.stdout + run.stderr);
    assert.deepEqual(readCalls(fixture.calls), [URL_FOR("c.stl")], "only the new asset may transfer");
    assert.deepEqual(archiveEntries(fixture).sort(), ["a.stl", "b.stl", "c.stl"]);
    assert.equal(entryContent(fixture, "c.stl"), payloadFor(URL_FOR("c.stl")));
    assert.equal(entryContent(fixture, "a.stl"), payloadFor(URL_FOR("a.stl")), "unchanged assets reused without payload transfers");
    assert.equal(fs.readFileSync(path.join(fixture.stlDir, "_versions", versionsSnapshots(fixture)[0])).length > 0, true, "the previous archive version is preserved");
    assert.match(run.stdout, /New assets: 1/);
});

test("replaced asset: changed payload re-downloaded, entry updated, old version preserved", (t) => {
    const jqReady = bash(["-c", "command -v jq"]).status === 0;
    if (!jqReady) t.skip("requires native jq");
    const freshFiles = [item({ ...UNCHANGED_FILES[0], size: 999, created_at: "2026-06-06T06:06:06Z" }), UNCHANGED_FILES[1]];
    const fixture = makeFixture(t, { archivedFiles: UNCHANGED_FILES, freshFiles });

    const run = runStep2(fixture);
    assert.equal(run.status, 0, run.stdout + run.stderr);
    assert.deepEqual(readCalls(fixture.calls), [URL_FOR("a.stl")], "only the revised asset may transfer");
    assert.equal(entryContent(fixture, "a.stl"), payloadFor(URL_FOR("a.stl")));
    assert.equal(entryContent(fixture, "b.stl"), payloadFor(URL_FOR("b.stl")));
    assert.equal(versionsSnapshots(fixture).length, 1, "exactly one previous version snapshot");
    assert.match(run.stdout, /Revised assets: 1/);
    assert.match(run.stdout, /Historical archive versions preserved in _versions: 1/);
});

test("renamed asset: old entry removed, new entry present, previous version preserved", (t) => {
    const jqReady = bash(["-c", "command -v jq"]).status === 0;
    if (!jqReady) t.skip("requires native jq");
    const freshFiles = [UNCHANGED_FILES[0], { id: 2, filename: "b-renamed.stl", created_at: "2024-01-01T00:00:00Z", size: 14, url: URL_FOR("b-renamed.stl") }];
    const fixture = makeFixture(t, { archivedFiles: UNCHANGED_FILES, freshFiles });

    const run = runStep2(fixture);
    assert.equal(run.status, 0, run.stdout + run.stderr);
    assert.deepEqual(archiveEntries(fixture).sort(), ["a.stl", "b-renamed.stl"], "the old entry must not survive beside the renamed one");
    assert.equal(entryContent(fixture, "b-renamed.stl"), payloadFor(URL_FOR("b-renamed.stl")));
    assert.equal(versionsSnapshots(fixture).length, 1);
    assert.match(run.stdout, /Revised assets: 1/);
});

test("removed asset: kept in the archive, reported, no transfer", (t) => {
    const jqReady = bash(["-c", "command -v jq"]).status === 0;
    if (!jqReady) t.skip("requires native jq");
    const fixture = makeFixture(t, { archivedFiles: UNCHANGED_FILES, freshFiles: [UNCHANGED_FILES[0]] });

    const run = runStep2(fixture);
    assert.equal(run.status, 0, run.stdout + run.stderr);
    assert.deepEqual(readCalls(fixture.calls), [], "a removal alone never transfers");
    assert.ok(archiveEntries(fixture).includes("b.stl"), "files that disappeared from the metadata are preserved");
    assert.match(run.stdout, /Assets removed from the remote metadata \(kept in your archive\): 1/);
    assert.equal(versionsSnapshots(fixture).length, 0, "no archive rewrite happened");
    assert.deepEqual(readArchivedMeta(fixture.workspace).files.items, metadata([UNCHANGED_FILES[0]]).files.items, "the fresh metadata is committed");
});

test("failed update: transfer failure leaves the previous archive and metadata intact", (t) => {
    const jqReady = bash(["-c", "command -v jq"]).status === 0;
    if (!jqReady) t.skip("requires native jq");
    const freshFiles = [item({ ...UNCHANGED_FILES[0], size: 999, created_at: "2026-06-06T06:06:06Z" }), UNCHANGED_FILES[1]];
    const fixture = makeFixture(t, { archivedFiles: UNCHANGED_FILES, freshFiles });
    const archiveBefore = fs.readFileSync(fixture.archive);
    const metaBefore = fs.readFileSync(path.join(fixture.workspace, "_metadata", `model_${MODEL_ID}.json`));

    const run = runStep2(fixture, { MMF_TEST_FAIL_URLS: URL_FOR("a.stl") });
    assert.equal(run.status, 5, "a failed update is a partial completion (exit 5)");
    assert.equal(Buffer.compare(archiveBefore, archiveBytes(fixture)), 0, "the previous working archive must stay intact");
    assert.equal(Buffer.compare(metaBefore, fs.readFileSync(path.join(fixture.workspace, "_metadata", `model_${MODEL_ID}.json`))), 0, "the archived metadata must not be committed");
    assert.equal(fs.existsSync(path.join(fixture.workspace, "_metadata", `model_${MODEL_ID}.fresh.json`)), true, "the fresh side file survives for the retry");
    assert.equal(fs.existsSync(path.join(fixture.modelDir, "_versions")), false, "no version snapshot on a failed update");
    assert.match(run.stdout, /Models checked: 1 \(unchanged: 0, updated: 0, failed: 1\)/);
});

test("interrupted update: SIGTERM mid-transfer keeps the archive intact; the re-run completes it", async (t) => {
    const jqReady = bash(["-c", "command -v jq"]).status === 0;
    if (!jqReady) t.skip("requires native jq");
    const freshFiles = [item({ ...UNCHANGED_FILES[0], size: 999, created_at: "2026-06-06T06:06:06Z" }), UNCHANGED_FILES[1]];
    const fixture = makeFixture(t, { archivedFiles: UNCHANGED_FILES, freshFiles });
    const archiveBefore = archiveBytes(fixture);

    // Run Step-2 asynchronously and interrupt it while the replacement
    // transfer is in flight (the worker writes the .part file, then sleeps).
    // Args must be POSIX-mapped for Git Bash exactly like the sync runs;
    // an unmapped Windows path makes the script resolve SCRIPT_DIR wrong.
    const child = spawn(BASH, [toBashPath(STEP2)], {
        cwd: fixture.workspace,
        env: {
            ...pipelineEnv("step2-full", step2Configured(fixture), {
                ...step2TestControls(fixture),
                MMF_TEST_SLOW_URLS: URL_FOR("a.stl"),
                // Portable "sleep 5" for the worker: Windows has no sleep(1).
                MMF_TEST_SLEEP_CMD: process.platform === "win32" ? "ping -n 6 127.0.0.1 > nul" : "sleep 5"
            })
        },
        stdio: ["pipe", "pipe", "pipe"]
    });
    let run1err = "";
    child.stderr.on("data", (c) => { run1err += c; });
    child.stdin.write("PHPSESSID=fixture-php; cf_clearance=fixture-edge\n");
    let stdout = "";
    child.stdout.on("data", (c) => { stdout += c; });
    const deadline = Date.now() + 60000;
    while (Date.now() < deadline && readCalls(fixture.calls).length === 0) {
        await new Promise((r) => setTimeout(r, 100));
    }
    assert.notEqual(readCalls(fixture.calls).length, 0,
        `the interrupted update must have started its transfer (run1 output tail:\n${stdout.slice(-1200) || "(no stdout captured)"}\nstderr: ${run1err.slice(-800) || "(none)"})`);
    await new Promise((r) => setTimeout(r, 1500));
    child.kill("SIGTERM");
    const code = await new Promise((r) => child.on("close", (c) => r(c)));
    assert.ok(code !== 0, "the interrupted run must not report success");

    assert.equal(Buffer.compare(archiveBefore, archiveBytes(fixture)), 0, "the interrupted update must leave the working archive intact");
    assert.equal(fs.existsSync(path.join(fixture.workspace, "_metadata", `model_${MODEL_ID}.fresh.json`)), true, "the fresh side file survives the interruption");
    assert.equal(versionsSnapshots(fixture).length, 0, "no snapshot before the update commits");

    // Re-run with a healthy worker: the plan is re-detected and completed.
    const rerun = runStep2(fixture);
    assert.equal(rerun.status, 0, rerun.stdout + rerun.stderr);
    assert.equal(entryContent(fixture, "a.stl"), payloadFor(URL_FOR("a.stl")));
    assert.equal(versionsSnapshots(fixture).length, 1, "exactly one version snapshot after the completed update");
    assert.deepEqual(readArchivedMeta(fixture.workspace).files.items, metadata(freshFiles).files.items, "the update is committed after the re-run");
    assert.match(rerun.stdout, /updated: 1/);
});

test("models without a fresh side file are NOT checked and reported separately", (t) => {
    const jqReady = bash(["-c", "command -v jq"]).status === 0;
    if (!jqReady) t.skip("requires native jq");
    // An archived model whose Step 1 refresh failed (no .fresh side file)
    // must be skipped exactly as before AND counted as "not checked" — it
    // must never inflate the checked/unchanged/failed numbers.
    const fixture = makeFixture(t, { archivedFiles: UNCHANGED_FILES, freshFiles: UNCHANGED_FILES });
    fs.rmSync(path.join(fixture.workspace, "_metadata", `model_${MODEL_ID}.fresh.json`), { force: true });
    const archiveBefore = archiveBytes(fixture);

    const run = runStep2(fixture);
    assert.equal(run.status, 0, run.stdout + run.stderr);
    assert.deepEqual(readCalls(fixture.calls), [], "a model without fresh metadata is skipped without transfers");
    assert.equal(Buffer.compare(archiveBefore, archiveBytes(fixture)), 0);
    assert.match(run.stdout, /Models checked: 0 \(unchanged: 0, updated: 0, failed: 0\)/);
    assert.match(run.stdout, /Models NOT checked \(fresh metadata unavailable — refresh failed\): 1/);
    assert.match(run.stdout, /Update checking: ENABLED/);
});

test("the startup diagnostic reports update checking as disabled when the GUI turns it off", (t) => {
    const jqReady = bash(["-c", "command -v jq"]).status === 0;
    if (!jqReady) t.skip("requires native jq");
    const fixture = makeFixture(t, { archivedFiles: UNCHANGED_FILES, freshFiles: UNCHANGED_FILES });
    const run = runStep2(fixture, { MMF_CHECK_UPDATES: "0" });
    assert.equal(run.status, 0, run.stdout + run.stderr);
    assert.match(run.stdout, /Update checking: disabled/);
    assert.doesNotMatch(run.stdout, /Models checked: 1/, "a disabled check must not verify the archive");
});

test("zero-transfer subsequent run: after a committed update the same fresh metadata changes nothing", (t) => {
    const jqReady = bash(["-c", "command -v jq"]).status === 0;
    if (!jqReady) t.skip("requires native jq");
    // First run: commit an update (added asset).
    const freshFiles = [...UNCHANGED_FILES, { id: 3, filename: "c.stl", created_at: "2026-01-01T00:00:00Z", size: 100, url: URL_FOR("c.stl") }];
    const fixture = makeFixture(t, { archivedFiles: UNCHANGED_FILES, freshFiles });
    const first = runStep2(fixture);
    assert.equal(first.status, 0, first.stdout + first.stderr);
    const committed = readArchivedMeta(fixture.workspace);
    const archiveAfterFirst = fs.readFileSync(fixture.archive);
    const versionsAfterFirst = versionsSnapshots(fixture).length;

    // Second run: fresh metadata identical to what was committed. The calls
    // ledger is cleared first — it accumulates across runs.
    fs.writeFileSync(path.join(fixture.workspace, "_metadata", `model_${MODEL_ID}.fresh.json`), JSON.stringify(committed));
    fs.rmSync(fixture.calls, { force: true });
    const second = runStep2(fixture);
    assert.equal(second.status, 0, second.stdout + second.stderr);
    assert.deepEqual(readCalls(fixture.calls), [], "the subsequent run must not transfer anything");
    assert.equal(Buffer.compare(archiveAfterFirst, fs.readFileSync(fixture.archive)), 0, "the archive must not be rewritten");
    assert.equal(versionsSnapshots(fixture).length, versionsAfterFirst, "no new version snapshot for an unchanged model");
    assert.match(second.stdout, /unchanged: 1/);
});
