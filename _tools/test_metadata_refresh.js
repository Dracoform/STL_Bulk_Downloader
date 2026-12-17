const assert = require("node:assert/strict");
const test = require("node:test");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

// End-to-end Step-1 regression for the update check's metadata refresh
// (alpha.32 live regression: the GUI configured MMF_METADATA_REFRESH but the
// Electron step-environment allowlist stripped it, so Step 1 skipped every
// existing metadata record and Step 2 never saw a fresh side file). The
// PRODUCT environment goes through the real buildWorkflowEnvironment —
// exactly the packaged app's path — with only the offline-worker knobs
// appended.
const TEST_PATH = process.platform === "win32" ? process.env.PATH : "/home/hermy/.local/bin:/usr/bin:/bin";
const REPO = path.resolve(__dirname, "..");
const BASH = process.platform === "win32" ? "bash" : "/bin/bash";
const STEP1 = path.join(REPO, "1_mmf_download_metadata.sh");
const MODEL_ID = 102539;
const MODEL_NAME = "Refresh Check";
const CREATOR = "Northern Miniatures";
const URL_FOR = (n) => `https://www.myminifactory.com/download/${MODEL_ID}?downloadfile=${n}`;

function toBashPath(p) {
    if (process.platform !== "win32") return p;
    let posix = p.replace(/\\/g, "/");
    if (/^([A-Za-z]):/.test(posix)) posix = `/${posix[0].toLowerCase()}${posix.slice(2)}`;
    return posix;
}

function bash(args, { cwd, env = {}, input = "" } = {}) {
    return spawnSync(BASH, args.map(toBashPath), {
        cwd,
        env: { ...env },
        encoding: "utf8",
        input,
        maxBuffer: 32 * 1024 * 1024
    });
}

const item = (over = {}) => ({
    id: over.id, filename: over.filename,
    created_at: over.created_at, size: over.size,
    download_url: over.url
});

function makeFixture(t, { withModelDir = true } = {}) {
    const workspace = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "mmf-metadata-refresh-")));
    t.after(() => fs.rmSync(workspace, { recursive: true, force: true }));
    fs.mkdirSync(path.join(workspace, "_metadata"), { recursive: true });
    const archived = {
        id: MODEL_ID, name: MODEL_NAME, is_bought: true,
        creator: { id: 9, name: CREATOR },
        files: { items: [item({ id: 1, filename: "a.stl", created_at: "2024-01-01T00:00:00Z", size: 100, url: URL_FOR("a.stl") })] }
    };
    fs.writeFileSync(path.join(workspace, "_metadata", `model_${MODEL_ID}.json`), JSON.stringify(archived));
    fs.writeFileSync(path.join(workspace, "model_ids.txt"), `${MODEL_ID}\n`);
    if (withModelDir) {
        // The archived model: refreshes only target ids with an existing
        // model directory.
        const modelDir = path.join(workspace, CREATOR, MODEL_NAME);
        fs.mkdirSync(modelDir, { recursive: true });
        fs.writeFileSync(path.join(modelDir, `model_${MODEL_ID}.json`), JSON.stringify(archived));
    }
    // Offline metadata worker: serves the v2 object API route with a valid
    // metadata document whose upload time moved (a detectable update).
    const worker = path.join(workspace, "worker.js");
    fs.writeFileSync(worker, `#!${process.execPath}
const fs = require("node:fs");
const input = fs.readFileSync(0, "utf8");
const [url, cookie] = input.split("\\0");
if (!/^https:\\/\\/www\\.myminifactory\\.com\\/api\\/v2\\/objects\\//.test(url)) process.exit(90);
if (!/^PHPSESSID=fixture-php; cf_clearance=fixture-edge/.test(cookie || "")) process.exit(91);
const doc = ${JSON.stringify({
        id: MODEL_ID, name: MODEL_NAME, is_bought: true,
        creator: { id: 9, name: CREATOR },
        files: { items: [item({ id: 1, filename: "a.stl", created_at: "2026-06-06T06:06:06Z", size: 100, url: URL_FOR("a.stl") })] }
    })};
fs.writeFileSync(process.argv[4], JSON.stringify(doc));
console.log("200");
`, { mode: 0o700 });

    // The PRODUCT environment through the real Electron builder for step1.
    const configured = {
        PATH: process.env.PATH,
        MMF_HTTP_ELECTRON: worker,
        MMF_EMIT_PROGRESS: "1",
        MMF_METADATA_DELAY_SEC: "0",
        MMF_DOWNLOAD_ROOT: workspace,
        MMF_MODEL_IDS_PATH: path.join(workspace, "model_ids.txt")
    };
    return { workspace, worker, configured };
}

function runStep1(fixture, { refresh } = {}) {
    const configured = { ...fixture.configured };
    if (refresh !== undefined) configured.MMF_METADATA_REFRESH = refresh ? "1" : "0";
    // Test-only knobs appended after the production filter: the offline
    // worker's process isolation and its stdout channel.
    const env = {
        ...buildSafeEnv(configured),
        MMF_TEST_CALLS: path.join(fixture.workspace, "metadata-calls")
    };
    return bash([STEP1], { cwd: fixture.workspace, env, input: "PHPSESSID=fixture-php; cf_clearance=fixture-edge\n" });
}

function buildSafeEnv(configured) {
    const { buildWorkflowEnvironment } = require(path.join(REPO, "electron", "workflow-environment.js"));
    return buildWorkflowEnvironment("step1", process.env, configured, process.platform);
}

test("enabled update check: archived metadata is refreshed into .fresh side files without clobbering", (t) => {
    const jqReady = spawnSync("bash", ["-c", "command -v jq"], { env: { ...process.env, PATH: TEST_PATH } }).status === 0;
    if (!jqReady) t.skip("requires native jq");
    const fixture = makeFixture(t);
    const archivedBefore = fs.readFileSync(path.join(fixture.workspace, "_metadata", `model_${MODEL_ID}.json`));

    const run = runStep1(fixture, { refresh: true });
    assert.equal(run.status, 0, run.stdout + run.stderr);
    assert.match(run.stdout, /Update checking: ENABLED/);

    const freshPath = path.join(fixture.workspace, "_metadata", `model_${MODEL_ID}.fresh.json`);
    assert.equal(fs.existsSync(freshPath), true, "the fresh side file must be written for the Step 2 comparison");
    const fresh = JSON.parse(fs.readFileSync(freshPath, "utf8"));
    assert.equal(fresh.files.items[0].created_at, "2026-06-06T06:06:06Z", "the fresh copy carries the new upload time");
    const archived = JSON.parse(fs.readFileSync(path.join(fixture.workspace, "_metadata", `model_${MODEL_ID}.json`), "utf8"));
    assert.equal(archived.files.items[0].created_at, "2024-01-01T00:00:00Z",
        "the archived metadata must never be clobbered by the refresh (Step 2 compares against the OLD state)");
    assert.match(run.stdout, /fresh metadata side files written: 1/);
});

test("disabled update check: existing metadata is skipped without any refresh", (t) => {
    const jqReady = spawnSync("bash", ["-c", "command -v jq"], { env: { ...process.env, PATH: TEST_PATH } }).status === 0;
    if (!jqReady) t.skip("requires native jq");
    const fixture = makeFixture(t);
    const run = runStep1(fixture, { refresh: false });
    assert.equal(run.status, 0, run.stdout + run.stderr);
    assert.match(run.stdout, /Update checking: disabled/);
    assert.equal(fs.existsSync(path.join(fixture.workspace, "_metadata", `model_${MODEL_ID}.fresh.json`)), false,
        "no side file may be written when update checking is off");
});
