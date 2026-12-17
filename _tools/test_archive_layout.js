// Acceptance tests for the hierarchical archive layout
// <Creator>/<Model>/{STL,Images}/ + _metadata/ + _downloaded/ at the workspace root,
// the flat->hierarchical migration, and zero-transfer reruns.
//
//   node _tools/test_archive_layout.js
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const test = require("node:test");

const repository = path.resolve(__dirname, "..");
const step2 = path.join(repository, "mmf_download_stl_files_enhanced.sh");
const migrate = path.join(repository, "mmf-migrate-layout.sh");
const layoutModule = require("../electron/archive-layout");

// Windows runners expose the workflow's Git Bash as "bash" on PATH; POSIX has /bin/bash.
const BASH = process.platform === "win32" ? "bash" : "/bin/bash";
const TEST_PATH = process.platform === "win32"
    ? process.env.PATH
    : "/home/hermy/.local/bin:/usr/bin:/bin";

// Native-tool availability must mirror what the pipeline actually resolves:
// `which` for POSIX, and on Windows the vendored tools/ binaries (the same
// mmf-archive-tools resolver the app uses) plus jq from PATH. A plain
// `which zip` fails on Windows runners even though the app ships zip.exe,
// which used to silently skip the whole native suite on the platform that
// ships the app.
const nativeTool = (name) => spawnSync("which", [name]).status === 0
    || spawnSync("bash", ["-c", `command -v ${name}`],
        { env: { ...process.env, PATH: TEST_PATH } }).status === 0;
const vendoredTool = (name) => {
    if (process.platform !== "win32") return true;
    const candidates = [
        path.join(repository, "tools", `${name}.exe`),
        path.join(repository, `${name}.exe`)
    ];
    return candidates.some((candidate) => fs.existsSync(candidate));
};
const nativeReady = ["jq", "zip", "unzip"].every((name) => nativeTool(name) || vendoredTool(name));

function scratch(t, label) {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `stl-layout-${label}-`)));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    return dir;
}

// Git Bash needs POSIX-style paths ("D:\a\b" -> "/d/a/b") on Windows.
function toBashPath(p) {
    if (process.platform !== "win32") return p;
    return p.replace(/^([A-Za-z]):/, (_m, drive) => `/${drive.toLowerCase()}`).replace(/\\/g, "/");
}

function bash(args, options) {
    return spawnSync(BASH, args.map(toBashPath), { encoding: "utf8", ...options });
}

// The PRODUCT environment passes through the real Electron step-environment
// builder exactly as the packaged app does (alpha.32 regression: the GUI's
// update-check settings were configured but silently stripped by the step
// allowlists). Only the suite's offline-worker knobs are appended afterwards
// — they are not product variables and must never weaken the production
// filter.
const { buildWorkflowEnvironment } = require(path.join(repository, "electron", "workflow-environment.js"));
function step2Env(workspace, worker) {
    return {
        ...buildWorkflowEnvironment("step2-full", process.env, {
            PATH: process.env.PATH,
            MMF_HTTP_ELECTRON: worker,
            MMF_EMIT_PROGRESS: "1",
            MMF_STL_FILE_DELAY_SEC: "0",
            MMF_IMAGE_DELAY_SEC: "0",
            MMF_MIN_FREE_SPACE_GB: "0",
            MMF_ARCHIVE_MODE: "0",
            MMF_CHECK_UPDATES: "0"
        }, process.platform),
        HOME: workspace,
        MMF_WHOLE_MODEL_ROUTE: "0",
        MMF_DISK_MARGIN_MB_PER_FILE: "0",
        MMF_DISK_MARGIN_MB_MODEL: "0"
    };
}

function writeMetadata(workspace, id, name, creator) {
    const items = [{ filename: `${name}-main.stl`, size: 4, download_url: `https://www.myminifactory.com/download/${id}?downloadfile=${name}-main.stl` }];
    fs.writeFileSync(path.join(workspace, `model_${id}.json`), JSON.stringify({
        id, name, is_bought: true,
        creator,
        files: { items }
    }));
}

function offlineStep2Worker(dir, calls) {
    const worker = path.join(dir, "offline-http");
    fs.writeFileSync(worker, `#!${process.execPath}
const fs = require("node:fs");
const [url, cookie] = fs.readFileSync(0, "utf8").split("\\0");
if (!url.startsWith("https://www.myminifactory.com/download/") || !cookie.startsWith("PHPSESSID=fixture-")) process.exit(90);
fs.appendFileSync(${JSON.stringify(calls)}, "file\\n", { mode: 0o600 });
fs.writeFileSync(process.argv[4], "mesh", { mode: 0o600 });
console.log("200");
`, { mode: 0o700 });
    return worker;
}

// ---------------------------------------------------------------------------
// Grouping by creator from each model's own metadata (GUI state is irrelevant)

test("models from multiple creators are grouped by their metadata creator", {
    skip: !nativeReady && "requires native jq/zip/unzip"
}, (t) => {
    const workspace = scratch(t, "grouping");
    writeMetadata(workspace, 101, "Alpha One", { id: 9, name: "Northern Miniatures" });
    writeMetadata(workspace, 202, "Beta Two", { id: 10, name: "Southern Forge" });
    const calls = path.join(workspace, "calls");
    const env = step2Env(workspace, offlineStep2Worker(workspace, calls));
    const run = bash([step2], { cwd: workspace, env, input: "PHPSESSID=fixture-php; cf_clearance=fixture-edge\n" });
    assert.equal(run.status, 0, run.stderr + run.stdout);

    const a = path.join(workspace, "Northern Miniatures", "Alpha One");
    const b = path.join(workspace, "Southern Forge", "Beta Two");
    assert.equal(fs.existsSync(path.join(a, "STL", "Alpha_One.zip")), true, run.stdout);
    assert.equal(fs.existsSync(path.join(b, "STL", "Beta_Two.zip")), true);
    assert.equal(fs.existsSync(path.join(a, "model_101.json")), true);
    assert.equal(fs.existsSync(path.join(workspace, "stl_files")), false, "the flat tree is not created for new models");
});

// ---------------------------------------------------------------------------
// Identically named models from different creators stay separate

test("identically named models from different creators live in separate creator folders", {
    skip: !nativeReady && "requires native jq/zip/unzip"
}, (t) => {
    const workspace = scratch(t, "samename");
    writeMetadata(workspace, 301, "Cool Model", { id: 9, name: "Northern Miniatures" });
    writeMetadata(workspace, 302, "Cool Model", { id: 10, name: "Southern Forge" });
    const calls = path.join(workspace, "calls");
    const env = step2Env(workspace, offlineStep2Worker(workspace, calls));
    const run = bash([step2], { cwd: workspace, env, input: "PHPSESSID=fixture-php; cf_clearance=fixture-edge\n" });
    assert.equal(run.status, 0, run.stderr + run.stdout);
    assert.equal(fs.existsSync(path.join(workspace, "Northern Miniatures", "Cool Model", "STL", "Cool_Model.zip")), true, run.stdout);
    assert.equal(fs.existsSync(path.join(workspace, "Southern Forge", "Cool Model", "STL", "Cool_Model.zip")), true);
});

// ---------------------------------------------------------------------------
// Naming collisions within one creator resolve with the stable model id

test("same-name models within one creator are disambiguated by model id", {
    skip: !nativeReady && "requires native jq/zip/unzip"
}, (t) => {
    const workspace = scratch(t, "collision");
    writeMetadata(workspace, 401, "Cool Model", { id: 9, name: "Northern Miniatures" });
    writeMetadata(workspace, 402, "Cool Model", { id: 9, name: "Northern Miniatures" });
    const calls = path.join(workspace, "calls");
    const env = step2Env(workspace, offlineStep2Worker(workspace, calls));
    const run = bash([step2], { cwd: workspace, env, input: "PHPSESSID=fixture-php; cf_clearance=fixture-edge\n" });
    assert.equal(run.status, 0, run.stderr + run.stdout);
    assert.equal(fs.existsSync(path.join(workspace, "Northern Miniatures", "Cool Model", "STL", "Cool_Model.zip")), true);
    assert.equal(fs.existsSync(path.join(workspace, "Northern Miniatures", "Cool Model_402", "STL", "Cool_Model.zip")), true);
    // A rerun adopts its own directory again (resume-safe).
    const rerun = bash([step2], { cwd: workspace, env, input: "PHPSESSID=fixture-php; cf_clearance=fixture-edge\n" });
    assert.equal(rerun.status, 0, rerun.stderr + rerun.stdout);
    assert.equal(fs.readFileSync(calls, "utf8"), "file\nfile\n", "the rerun transferred nothing");
});

// ---------------------------------------------------------------------------
// Migration: flat -> hierarchical, byte-for-byte, zero network, resumable

test("migration moves flat archives into the hierarchical layout without transfers", (t) => {
    const workspace = scratch(t, "migrate");
    fs.mkdirSync(path.join(workspace, "stl_files", "501_Cool Model", "images"), { recursive: true });
    fs.mkdirSync(path.join(workspace, "stl_files", "502_Cool Model"), { recursive: true });
    fs.writeFileSync(path.join(workspace, "model_501.json"), JSON.stringify({
        id: 501, name: "Cool Model", creator: { id: 9, name: "Northern Miniatures" }, files: { items: [] }
    }));
    fs.writeFileSync(path.join(workspace, "model_502.json"), JSON.stringify({
        id: 502, name: "Cool Model", creator: { id: 9, name: "Northern Miniatures" }, files: { items: [] }
    }));
    const zipBytes = "PK\x03\x04fixture-bytes";
    fs.writeFileSync(path.join(workspace, "stl_files", "501_Cool Model", "Cool Model.zip"), zipBytes);
    fs.writeFileSync(path.join(workspace, "stl_files", "501_Cool Model", "images", "render.jpg"), "img");
    fs.writeFileSync(path.join(workspace, "stl_files", "502_Cool Model", "Other.zip"), "PK\x03\x04other");
    fs.mkdirSync(path.join(workspace, "_downloaded"), { recursive: true });
    fs.writeFileSync(path.join(workspace, "_downloaded", "Northern.json"), JSON.stringify({ version: 1, ids: [501], legacyIds: [] }));

    // Preview changes nothing.
    const preview = bash([migrate, "--preview", workspace], { env: { ...process.env, PATH: TEST_PATH } });
    assert.equal(preview.status, 0, preview.stderr + preview.stdout);
    assert.match(preview.stdout, /Nothing has been changed/);
    assert.equal(fs.existsSync(path.join(workspace, "stl_files", "501_Cool Model", "Cool Model.zip")), true);

    // Apply moves everything; creator ZIP bytes are preserved exactly.
    const apply = bash([migrate, "--apply", workspace], { env: { ...process.env, PATH: TEST_PATH } });
    assert.equal(apply.status, 0, apply.stderr + apply.stdout);
    assert.equal(fs.readFileSync(path.join(workspace, "Northern Miniatures", "Cool Model", "STL", "Cool Model.zip"), "utf8"), zipBytes);
    assert.equal(fs.readFileSync(path.join(workspace, "Northern Miniatures", "Cool Model", "Images", "render.jpg"), "utf8"), "img");
    assert.equal(fs.readFileSync(path.join(workspace, "Northern Miniatures", "Cool Model_502", "STL", "Other.zip"), "utf8"), "PK\x03\x04other");
    assert.equal(fs.existsSync(path.join(workspace, "_metadata", "model_501.json")), true);
    assert.equal(fs.existsSync(path.join(workspace, "_downloaded", "Northern.json")), true);
    assert.equal(fs.existsSync(path.join(workspace, "stl_files")), false, "the empty flat tree is removed after a clean migration");

    // A zero-transfer rerun of Step 2 recognizes the migrated models.
    const calls = path.join(workspace, "calls");
    const env = step2Env(workspace, offlineStep2Worker(workspace, calls));
    // Migrated metadata is in _metadata now; the run sees complete
    // models with their archives and transfers nothing.
    const rerun = bash([step2], { cwd: workspace, env, input: "PHPSESSID=fixture-php; cf_clearance=fixture-edge\n" });
    assert.equal(rerun.status, 0, rerun.stderr + rerun.stdout);
    assert.equal(fs.existsSync(calls), false, "the rerun transferred nothing after migration");
});

test("migration is resumable and never overwrites conflicts", (t) => {
    const workspace = scratch(t, "migrateresume");
    fs.mkdirSync(path.join(workspace, "stl_files", "601_Cool Model"), { recursive: true });
    fs.writeFileSync(path.join(workspace, "model_601.json"), JSON.stringify({
        id: 601, name: "Cool Model", creator: { id: 9, name: "Northern Miniatures" }, files: { items: [] }
    }));
    fs.writeFileSync(path.join(workspace, "stl_files", "601_Cool Model", "Cool Model.zip"), "PK\x03\x04one");

    // First apply succeeds.
    const env = { ...process.env, PATH: TEST_PATH };
    assert.equal(bash([migrate, "--apply", workspace], { env }).status, 0);

    // A conflicting file appears in the flat tree for the same model with
    // DIFFERENT bytes: it must never be overwritten at the destination.
    fs.mkdirSync(path.join(workspace, "stl_files", "601_Cool Model"), { recursive: true });
    fs.writeFileSync(path.join(workspace, "stl_files", "601_Cool Model", "Cool Model.zip"), "PK\x03\x04CONFLICT");
    const rerun = bash([migrate, "--apply", workspace], { env });
    assert.equal(rerun.status, 4, "a conflicting unit is reported, not silently overwritten");
    assert.equal(fs.readFileSync(path.join(workspace, "Northern Miniatures", "Cool Model", "STL", "Cool Model.zip"), "utf8"), "PK\x03\x04one", "the migrated archive was not overwritten");
    assert.equal(fs.readFileSync(path.join(workspace, "stl_files", "601_Cool Model", "Cool Model.zip"), "utf8"), "PK\x03\x04CONFLICT", "the conflicting file was preserved, not deleted");
});

// ---------------------------------------------------------------------------
// Shared resolution: the Electron module agrees with the bash module

test("the Electron layout module groups exactly like the bash module", (t) => {
    const workspace = scratch(t, "shared");
    const json = { id: 701, name: "Cool Model", creator: { id: 9, name: "Northern Miniatures" }, files: { items: [] } };
    const dir = layoutModule.resolveModelDir(layoutModule.modelsPath(workspace), "701", json);
    assert.equal(dir, path.join(workspace, "Northern Miniatures", "Cool Model"));
    const second = layoutModule.resolveModelDir(layoutModule.modelsPath(workspace), "702", json);
    assert.equal(second, path.join(workspace, "Northern Miniatures", "Cool Model_702"));
    // Download-history scanning recognizes the new tree and the legacy tree.
    fs.mkdirSync(path.join(dir, "STL"), { recursive: true });
    fs.writeFileSync(path.join(dir, "STL", "a.zip"), "PK");
    fs.mkdirSync(path.join(second, "STL"), { recursive: true });
    fs.writeFileSync(path.join(second, "STL", "b.zip"), "PK");
    const legacy = path.join(workspace, "stl_files", "801_Legacy Model");
    fs.mkdirSync(legacy, { recursive: true });
    fs.writeFileSync(path.join(legacy, "b.zip"), "PK");
    const scanned = layoutModule.scanModelIdsOnDisk(workspace);
    assert.deepEqual(scanned.ids, [701, 702, 801]);
    assert.equal(scanned.incomplete, 0);
});

// ---------------------------------------------------------------------------
// Missing archive/image recovery under the new layout (zero-transfer rerun)

test("a missing archive under the new layout is re-downloaded without touching existing assets", {
    skip: !nativeReady && "requires native jq/zip/unzip"
}, (t) => {
    const workspace = scratch(t, "recovery");
    writeMetadata(workspace, 901, "Cool Model", { id: 9, name: "Northern Miniatures" });
    const calls = path.join(workspace, "calls");
    const env = step2Env(workspace, offlineStep2Worker(workspace, calls));
    const input = "PHPSESSID=fixture-php; cf_clearance=fixture-edge\n";
    const first = bash([step2], { cwd: workspace, env, input });
    assert.equal(first.status, 0, first.stderr + first.stdout);

    // Remove the archive: the next run must recover exactly it.
    fs.rmSync(path.join(workspace, "Northern Miniatures", "Cool Model", "STL", "Cool_Model.zip"));
    const callsBefore = fs.existsSync(calls) ? fs.readFileSync(calls, "utf8").split("file\n").length - 1 : 0;
    const second = bash([step2], { cwd: workspace, env, input });
    assert.equal(second.status, 0, second.stderr + second.stdout);
    const callsAfter = fs.readFileSync(calls, "utf8").split("file\n").length - 1;
    assert.equal(callsAfter - callsBefore, 1, "exactly the missing archive was re-transferred");
    assert.equal(fs.existsSync(path.join(workspace, "Northern Miniatures", "Cool Model", "STL", "Cool_Model.zip")), true);

    // And a third run is again a zero-transfer rerun.
    const third = bash([step2], { cwd: workspace, env, input });
    assert.equal(third.status, 0, third.stderr + third.stdout);
    assert.equal(fs.readFileSync(calls, "utf8").split("file\n").length - 1, callsAfter);
});

// ---------------------------------------------------------------------------
// alpha.28 repair: the malformed extra models/ level is moved up one level
// without any transfer, preserving archives, images, metadata and history.

// Minimal helper: a real (valid) ZIP for fixture archives, since Step 2
// correctly re-downloads archives that fail integrity validation. When the
// zip binary is unavailable (some CI images), a raw-bytes fallback keeps the
// repair assertions runnable; callers then skip integrity-dependent asserts.
const zipAvailable = spawnSync("zip", ["--version"], { env: { ...process.env, PATH: TEST_PATH } }).status === 0
    || spawnSync("bash", ["-c", "command -v zip"], { env: { ...process.env, PATH: TEST_PATH } }).status === 0;
function makeValidZip(destPath, content) {
    const tmp = path.join(path.dirname(destPath), `.${path.basename(destPath)}.build`);
    fs.writeFileSync(tmp, content);
    if (!zipAvailable) {
        // Not a valid archive; only repair/move assertions stay meaningful.
        fs.renameSync(tmp, destPath);
        return;
    }
    const r = spawnSync("zip", ["-j", "-q", destPath, tmp], { env: { ...process.env, PATH: TEST_PATH } });
    fs.rmSync(tmp, { force: true });
    if (r.status !== 0) throw new Error(`zip failed: ${r.stderr}`);
}

test("the malformed alpha.28 models/ tree is repaired into the workspace root without transfers", (t) => {
    const workspace = scratch(t, "alpha28repair");
    // Malformed alpha.28 output as the user found it.
    fs.mkdirSync(path.join(workspace, "models", "Northern Miniatures", "Cool Model", "STL"), { recursive: true });
    fs.mkdirSync(path.join(workspace, "models", "Northern Miniatures", "Cool Model", "Images"), { recursive: true });
    fs.writeFileSync(path.join(workspace, "models", "Northern Miniatures", "Cool Model", "model_501.json"), JSON.stringify({ id: 501, name: "Cool Model", creator: { id: 9, name: "Northern Miniatures" }, files: { items: [] } }));
    makeValidZip(path.join(workspace, "models", "Northern Miniatures", "Cool Model", "STL", "Cool_Model.zip"), "alpha28-bytes");
    fs.writeFileSync(path.join(workspace, "models", "Northern Miniatures", "Cool Model", "Images", "render.jpg"), "img");
    fs.mkdirSync(path.join(workspace, "models", "_metadata"), { recursive: true });
    fs.writeFileSync(path.join(workspace, "models", "_metadata", "model_501.json"), JSON.stringify({ id: 501, name: "Cool Model", creator: { id: 9, name: "Northern Miniatures" }, files: { items: [] } }));
    fs.writeFileSync(path.join(workspace, "models", "_metadata", "501_missing_supplementary_assets.txt"), "2026-12-16 kind=image host=dl4.example.com reason=transfer-failed model=501 asset=image_1\n");
    fs.mkdirSync(path.join(workspace, "models", "_downloaded"), { recursive: true });
    fs.writeFileSync(path.join(workspace, "models", "_downloaded", "Northern.json"), JSON.stringify({ version: 1, ids: [501], legacyIds: [] }));

    const env = { ...process.env, PATH: TEST_PATH };
    const preview = bash([migrate, "--preview", workspace], { env });
    assert.equal(preview.status, 0, preview.stderr + preview.stdout);
    assert.match(preview.stdout, /moves up one level/);
    assert.equal(fs.existsSync(path.join(workspace, "models", "Northern Miniatures")), true, "preview changes nothing");

    const apply = bash([migrate, "--apply", workspace], { env });
    assert.equal(apply.status, 0, apply.stderr + apply.stdout);
    assert.equal(fs.readFileSync(path.join(workspace, "Northern Miniatures", "Cool Model", "STL", "Cool_Model.zip"), "utf8").includes("alpha28-bytes"), true);
    assert.equal(fs.readFileSync(path.join(workspace, "Northern Miniatures", "Cool Model", "Images", "render.jpg"), "utf8"), "img");
    assert.equal(fs.existsSync(path.join(workspace, "_metadata", "model_501.json")), true);
    assert.equal(fs.existsSync(path.join(workspace, "_metadata", "501_missing_supplementary_assets.txt")), true);
    assert.equal(fs.existsSync(path.join(workspace, "_downloaded", "Northern.json")), true);
    assert.equal(fs.existsSync(path.join(workspace, "models")), false, "the empty alpha.28 level is removed");

    // Zero-transfer rerun: the repaired model is recognized as complete.
    // Requires a valid fixture archive (needs the zip binary); skipped where
    // zip is unavailable because Step 2 correctly re-downloads invalid ones.
    if (!zipAvailable) return;
    const calls = path.join(workspace, "calls");
    const runEnv = step2Env(workspace, offlineStep2Worker(workspace, calls));
    fs.writeFileSync(path.join(workspace, "_metadata", "model_501.json"), JSON.stringify({
        id: 501, name: "Cool Model", is_bought: true, creator: { id: 9, name: "Northern Miniatures" },
        files: { items: [{ filename: "Cool Model-main.stl", size: 4, download_url: `https://www.myminifactory.com/download/501?downloadfile=Cool%20Model-main.stl` }] }
    }));
    const rerun = bash([step2], { cwd: workspace, env: runEnv, input: "PHPSESSID=fixture-php; cf_clearance=fixture-edge\n" });
    assert.equal(rerun.status, 0, rerun.stderr + rerun.stdout);
    assert.equal(fs.existsSync(calls), false, "the rerun transferred nothing after the repair");
});

// ---------------------------------------------------------------------------
// A workspace literally named "models" is the archive root like any other;
// no special-casing, no extra level.

test("a workspace named models is used directly as the archive root", (t) => {
    const outer = scratch(t, "outer");
    const workspace = path.join(outer, "models");
    fs.mkdirSync(workspace, { recursive: true });
    writeMetadata(workspace, 601, "Cool Model", { id: 9, name: "Northern Miniatures" });
    const calls = path.join(workspace, "calls");
    const env = step2Env(workspace, offlineStep2Worker(workspace, calls));
    const run = bash([step2], { cwd: workspace, env, input: "PHPSESSID=fixture-php; cf_clearance=fixture-edge\n" });
    assert.equal(run.status, 0, run.stderr + run.stdout);
    assert.equal(fs.existsSync(path.join(workspace, "Northern Miniatures", "Cool Model", "STL", "Cool_Model.zip")), true, run.stdout);
    assert.equal(fs.existsSync(path.join(workspace, "Northern Miniatures", "Cool Model", "model_601.json")), true);
    assert.equal(fs.existsSync(path.join(workspace, "models")), false, "no extra models/ level is appended");
});

// ---------------------------------------------------------------------------
// Creator resolution against real-world MMF metadata shapes: the flat
// catalog fields (creator_name/creator_id, as MMF's library feed delivers)
// and the creator-index fallback when object metadata carries no creator.

test("real-world MMF creator shapes resolve: flat catalog fields and creator index", {
    skip: !nativeReady && "requires native jq/zip/unzip"
}, (t) => {
    const workspace = scratch(t, "realshapes");

    // Shape 1: flat creator_name/creator_id as MMF catalog metadata delivers.
    const items1 = [{ filename: "Flat-main.stl", size: 4, download_url: "https://www.myminifactory.com/download/701?downloadfile=Flat-main.stl" }];
    fs.writeFileSync(path.join(workspace, "model_701.json"), JSON.stringify({
        id: 701, name: "Flat Named", is_bought: true, creator_id: 41, creator_name: "Stack KS", files: { items: items1 }
    }));
    // Shape 2: no creator anywhere in object metadata — resolved from the
    // authenticated creator index recorded by the Electron catalog load.
    const items2 = [{ filename: "Indexed-main.stl", size: 4, download_url: "https://www.myminifactory.com/download/702?downloadfile=Indexed-main.stl" }];
    fs.writeFileSync(path.join(workspace, "model_702.json"), JSON.stringify({
        id: 702, name: "Indexed Model", is_bought: true, files: { items: items2 }
    }));
    fs.mkdirSync(path.join(workspace, "_metadata"), { recursive: true });
    fs.writeFileSync(path.join(workspace, "_metadata", "creator_index.json"), JSON.stringify({
        version: 1, updated: "2026-12-17T00:00:00Z",
        models: { 702: { name: "Index Only Creator", id: "77", username: "indexonly" } }
    }));
    // Shape 3: no creator in metadata and none in the index — explicit
    // Unknown Creator with a diagnostic.
    const items3 = [{ filename: "Unknown-main.stl", size: 4, download_url: "https://www.myminifactory.com/download/703?downloadfile=Unknown-main.stl" }];
    fs.writeFileSync(path.join(workspace, "model_703.json"), JSON.stringify({
        id: 703, name: "Mystery Model", is_bought: true, files: { items: items3 }
    }));

    const calls = path.join(workspace, "calls");
    const env = step2Env(workspace, offlineStep2Worker(workspace, calls));
    const run = bash([step2], { cwd: workspace, env, input: "PHPSESSID=fixture-php; cf_clearance=fixture-edge\n" });
    assert.equal(run.status, 0, run.stderr + run.stdout);
    assert.equal(fs.existsSync(path.join(workspace, "Stack KS", "Flat Named", "STL", "Flat_Named.zip")), true, run.stdout);
    assert.equal(fs.existsSync(path.join(workspace, "Index Only Creator", "Indexed Model", "STL", "Indexed_Model.zip")), true);
    assert.equal(fs.existsSync(path.join(workspace, "Unknown Creator", "Mystery Model", "STL", "Mystery_Model.zip")), true);
    // The unresolved creator is reported explicitly, never silently.
    assert.match(run.stdout, /\[META\] Creator could not be determined for model 703/);
    assert.doesNotMatch(run.stdout, /\[META\] Creator could not be determined for model 701/);
    assert.doesNotMatch(run.stdout, /\[META\] Creator could not be determined for model 702/);
});
