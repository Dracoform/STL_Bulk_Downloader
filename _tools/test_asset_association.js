// Regression: filenames, asset routes, declared sizes and payloads stay
// correctly associated through metadata parsing, sanitization, dedupe and
// download execution — even when metadata entries are deliberately shuffled
// and their declared sizes are pairwise swapped (the shape of the upstream
// MMF size inconsistencies observed live on model 102539).
const assert = require("node:assert/strict");
const test = require("node:test");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const TEST_PATH = process.platform === "win32" ? process.env.PATH : "/home/hermy/.local/bin:/usr/bin:/bin";
const REPO = path.resolve(__dirname, "..");
const BASH = process.platform === "win32" ? "bash" : "/bin/bash";
const STEP2 = path.join(REPO, "mmf_download_stl_files_enhanced.sh");
const { buildWorkflowEnvironment } = require(path.join(REPO, "electron", "workflow-environment.js"));

// The PRODUCT environment passes through the real Electron step-environment
// builder exactly as the packaged app does (alpha.32 regression: the GUI's
// update-check settings were configured but silently stripped by the step
// allowlists). Only the suite's offline-worker knobs are appended afterwards
// — they are not product variables and must never weaken the production
// filter.
function pipelineEnv(step, configured, testControls = {}) {
    return {
        ...buildWorkflowEnvironment(step, process.env, configured, process.platform),
        ...testControls
    };
}

function step2Configured(worker) {
    return {
        PATH: process.env.PATH,
        MMF_HTTP_ELECTRON: worker,
        MMF_EMIT_PROGRESS: "1",
        MMF_STL_FILE_DELAY_SEC: "0",
        MMF_IMAGE_DELAY_SEC: "0",
        MMF_MIN_FREE_SPACE_GB: "0",
        MMF_ARCHIVE_MODE: "0",
        MMF_CHECK_UPDATES: "0"
    };
}

function toBashPath(p) {
    if (process.platform !== "win32") return p;
    let posix = p.replace(/\\/g, "/");
    if (/^([A-Za-z]):/.test(posix)) posix = `/${posix[0].toLowerCase()}${posix.slice(2)}`;
    return posix;
}

function bash(args, { cwd, env = {}, input = "" } = {}) {
    // Args are mapped to POSIX-style paths for Git Bash; the spawn cwd must
    // stay a native Windows path (Node cannot chdir into "/d/...").
    return spawnSync(BASH, args.map(toBashPath), {
        cwd,
        env: { ...process.env, PATH: TEST_PATH, ...env },
        encoding: "utf8",
        input,
        maxBuffer: 32 * 1024 * 1024
    });
}

test("shuffled metadata with pairwise-swapped declared sizes keeps every filename bound to its own payload", (t) => {
    // Mirror the pipeline's tool resolution: jq from PATH, and on Windows the
    // vendored tools/ binaries the app itself ships (mmf-archive-tools).
    const jqAvailable = spawnSync("bash", ["-c", "command -v jq"], { env: { ...process.env, PATH: TEST_PATH } }).status === 0;
    const unzipAvailable = spawnSync("bash", ["-c", "command -v unzip"], { env: { ...process.env, PATH: TEST_PATH } }).status === 0
        || (process.platform === "win32" && fs.existsSync(path.join(REPO, "tools", "unzip.exe")));
    if (!jqAvailable || !unzipAvailable) t.skip("requires native jq and unzip (or the vendored Windows tools)");
    const unzip = process.platform === "win32" ? path.join(REPO, "tools", "unzip.exe") : "unzip";

    const workspace = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "asset-assoc-")));
    t.after(() => fs.rmSync(workspace, { recursive: true, force: true }));

    // Four entries with DISTINCT routes and payloads. The declared sizes are
    // pairwise swapped (A<->B, C<->D) exactly like the live-observed reciprocal
    // matches on model 102539: if the pipeline ever associated files by size
    // or sorted entries by size, the payloads would end up under the wrong
    // names. Entry order is deliberately shuffled (not the natural A,B,C,D).
    const files = [
        { filename: "alpha.stl", url: "https://www.myminifactory.com/download/102539?downloadfile=alpha.stl", payload: "PAYLOAD-ALPHA", declaredSize: 200 },
        { filename: "bravo.stl", url: "https://www.myminifactory.com/download/102539?downloadfile=bravo.stl", payload: "PAYLOAD-BRAVO", declaredSize: 100 },
        { filename: "charlie.stl", url: "https://www.myminifactory.com/download/102539?downloadfile=charlie-hollow.stl", payload: "PAYLOAD-CHARLIE", declaredSize: 400 },
        { filename: "delta.stl", url: "https://www.myminifactory.com/download/102539?downloadfile=delta-hollow.stl", payload: "PAYLOAD-DELTA", declaredSize: 300 }
    ];
    const metadata = {
        id: 102539,
        name: "Shuffled Sizes",
        is_bought: true,
        creator: { id: 9, name: "Northern Miniatures" },
        files: {
            items: [files[2], files[0], files[3], files[1]].map((f) => ({
                filename: f.filename,
                download_url: f.url,
                size: f.declaredSize
            }))
        } // shuffled order
    };
    fs.writeFileSync(path.join(workspace, "model_102539.json"), JSON.stringify(metadata));

    // Offline worker: serves each route its own distinct payload and records
    // every requested route, so the test can prove URL->payload binding.
    const calls = path.join(workspace, "calls");
    const worker = path.join(workspace, "worker.js");
    fs.writeFileSync(worker, `#!${process.execPath}
const fs = require("node:fs");
const payloadByRoute = new Map(${JSON.stringify(files.map(f => [f.url, f.payload]))});
const input = fs.readFileSync(0, "utf8");
const [url, cookie] = input.split("\\0");
if (!/^https:\\/\\/www\\.myminifactory\\.com\\/download\\//.test(url)) process.exit(90);
if (!/^PHPSESSID=fixture-php; cf_clearance=fixture-edge/.test(cookie || "")) process.exit(91);
fs.appendFileSync(${JSON.stringify(calls)}, url + "\\n", { mode: 0o600 });
const payload = payloadByRoute.get(url) || "UNMAPPED-PAYLOAD";
fs.writeFileSync(process.argv[4], payload, { mode: 0o600 });
console.log("200");
`, { mode: 0o700 });

    const env = pipelineEnv("step2-full", step2Configured(worker), {
        HOME: workspace,
        MMF_WHOLE_MODEL_ROUTE: "0",
        MMF_DISK_MARGIN_MB_PER_FILE: "0",
        MMF_DISK_MARGIN_MB_MODEL: "0"
    });
    const run = bash([STEP2], { cwd: workspace, env, input: "PHPSESSID=fixture-php; cf_clearance=fixture-edge\n" });
    assert.equal(run.status, 0, run.stderr + run.stdout);

    // Every declared route was requested exactly once.
    if (!fs.existsSync(calls)) {
        assert.fail(`worker was never invoked (exit ${run.status}):\n${run.stdout}\n${run.stderr}`);
    }
    const requested = fs.readFileSync(calls, "utf8").split("\n").filter(Boolean);
    assert.deepEqual(requested.slice().sort(), files.map(f => f.url).slice().sort());

    // Each file contains ITS OWN payload under ITS OWN name — the swapped
    // declared sizes must not have cross-associated the payloads. The
    // pipeline packages per-file downloads into the generated model archive
    // and removes the loose files, so the binding is asserted via the ZIP.
    const modelDir = path.join(workspace, "Northern Miniatures", "Shuffled Sizes", "STL");
    const archive = path.join(modelDir, "Shuffled_Sizes.zip");
    assert.equal(fs.existsSync(archive), true, `archive missing:\n${run.stdout}\n${run.stderr}`);
    for (const f of files) {
        const entry = spawnSync(unzip, ["-p", archive, f.filename], { encoding: "utf8", env: { ...process.env, PATH: TEST_PATH } });
        assert.equal(entry.status, 0, `entry ${f.filename} missing from the archive: ${entry.stderr}`);
        assert.equal(entry.stdout, f.payload, `${f.filename} must contain its own payload`);
    }

    // Size mismatches are advisory only: the run must NOT have failed with
    // the declared sizes being wrong on every entry.
    assert.match(run.stdout, /Size differs from metadata/);
    assert.doesNotMatch(run.stdout, /Download partially completed/);
});
