const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { checkBash } = require("../electron/bash-resolver");

const repository = path.resolve(__dirname, "..");
const toolLibrary = path.join(repository, "mmf-archive-tools.sh");
const step2 = path.join(repository, "mmf_download_stl_files_enhanced.sh");
const nativeTool = (name) => fs.existsSync(`/usr/bin/${name}`);

function scratch(t) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "stl-native-step2-"));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    return dir;
}

const bashInfo = checkBash();
function bash(args, options) {
    if (!bashInfo.installed) {
        throw new Error(`No usable Bash executable found (resolved: "${bashInfo.path || ""}").`);
    }
    return spawnSync(bashInfo.path, args, { timeout: 10000, encoding: "utf8", ...options });
}

test("archive tools use native Unix executables and limit the bundled PE to Windows shells", {
    skip: !nativeTool("zip") || !nativeTool("unzip") || process.platform === "win32"
}, (t) => {
    const dir = scratch(t);
    const bundled = path.join(dir, "tools", "zip.exe");
    fs.mkdirSync(path.dirname(bundled));
    fs.writeFileSync(bundled, "synthetic Windows tool\n", { mode: 0o700 });
    for (const [platform, expectedZip] of [
        ["Darwin", "/usr/bin/zip"],
        ["Linux", "/usr/bin/zip"],
        ["MINGW64_NT-10.0", bundled]
    ]) {
        const result = bash(["-c", 'source "$1"; SCRIPT_DIR="$2"; fixture_system="$3"; archive_system() { printf "%s" "$fixture_system"; }; resolve_step2_archive_tools',
            "fixture", toolLibrary, dir, platform]);
        assert.equal(result.status, 0, result.stderr);
        assert.deepEqual(result.stdout.trim().split("\n"), [expectedZip, "/usr/bin/unzip"]);
    }
});

test("archive tool resolution rejects a PATH entry relative to the workspace", {
    skip: process.platform === "win32"
}, (t) => {
    const dir = scratch(t);
    const command = "fixture-native-tool";
    const tool = path.join(dir, "bin", command);
    fs.mkdirSync(path.dirname(tool));
    fs.writeFileSync(tool, "#!/bin/bash\nexit 0\n", { mode: 0o700 });
    const args = ["-c", 'source "$1"; PATH="$2"; resolve_archive_tool "$3"', "fixture", toolLibrary];
    const relative = bash([...args, "bin", command], { cwd: dir });
    assert.equal(relative.status, 1, relative.stderr);
    assert.equal(relative.stdout, "");
    const absolute = bash([...args, path.dirname(tool), command], { cwd: dir });
    assert.equal(absolute.status, 0, absolute.stderr);
    assert.equal(absolute.stdout.trim(), tool);
});

test("full Step 2 stops before creating output when archive tools are unavailable", {
    skip: !nativeTool("jq") || process.platform === "win32"
}, (t) => {
    const dir = scratch(t);
    const script = path.join(dir, path.basename(step2));
    fs.copyFileSync(step2, script);
    fs.copyFileSync(path.join(repository, "mmf-http.sh"), path.join(dir, "mmf-http.sh"));
    fs.copyFileSync(path.join(repository, "mmf-layout.sh"), path.join(dir, "mmf-layout.sh"));
    fs.writeFileSync(path.join(dir, "mmf-archive-tools.sh"), "resolve_step2_archive_tools() { return 1; }\n");
    fs.writeFileSync(path.join(dir, "model_42.json"), '{"id":42}');
    const result = bash([script], {
        cwd: dir,
        env: { PATH: "/usr/bin:/bin", TMPDIR: dir },
        input: "PHPSESSID=fixture-php; cf_clearance=fixture-edge\n"
    });
    assert.equal(result.status, 90, result.stderr + result.stdout);
    assert.match(result.stderr, /requires executable zip and unzip/);
    assert.equal(fs.existsSync(path.join(dir, "models")), false);
});

test("full Step 2 packages loose meshes on native Bash and resumes without another transfer", {
    skip: !["darwin", "linux"].includes(process.platform) || !["jq", "zip", "unzip"].every(nativeTool)
}, (t) => {
    const dir = scratch(t);
    const workspace = path.join(dir, "Library with spaces");
    fs.mkdirSync(workspace);
    const filenames = ["part-a.stl", "part-b.stl"];
    const bytes = "mesh";
    const items = filenames.map((filename) => ({
        filename,
        size: bytes.length,
        download_url: `https://www.myminifactory.com/download/42?downloadfile=${filename}`
    }));
    fs.writeFileSync(path.join(workspace, "model_42.json"), JSON.stringify({
        id: 42, name: "Synthetic Model", is_bought: true, files: { items }
    }));

    const worker = path.join(dir, "offline-http");
    const calls = path.join(dir, "calls");
    fs.writeFileSync(worker, `#!${process.execPath}
const fs = require("node:fs");
const [url, cookie] = fs.readFileSync(0, "utf8").split("\\0");
if (!url.startsWith("https://www.myminifactory.com/download/42?downloadfile=") ||
    !cookie.startsWith("PHPSESSID=fixture-")) process.exit(90);
fs.appendFileSync(${JSON.stringify(calls)}, "file\\n", { mode: 0o600 });
fs.writeFileSync(process.argv[4], ${JSON.stringify(bytes)}, { mode: 0o600 });
console.log("200");
`, { mode: 0o700 });
    const run = () => bash([step2], {
        cwd: workspace,
        env: {
            PATH: "/usr/bin:/bin",
            TMPDIR: dir,
            HOME: dir,
            MMF_HTTP_ELECTRON: worker,
            MMF_WHOLE_MODEL_ROUTE: "0",
            MMF_MIN_FREE_SPACE_MB: "0",
            MMF_DISK_MARGIN_MB_PER_FILE: "0",
            MMF_DISK_MARGIN_MB_MODEL: "0",
            MMF_STL_FILE_DELAY_SEC: "0",
            MMF_IMAGE_DELAY_SEC: "0"
        },
        input: "PHPSESSID=fixture-php; cf_clearance=fixture-edge\n"
    });
    const first = run();
    assert.equal(first.status, 0, first.stderr + first.stdout);
    // The workspace itself is the archive root (no extra "models/" level):
    // alpha.28 introduced that level and 89da826 removed it again.
    const archive = path.join(workspace, "Unknown Creator", "Synthetic Model", "STL", "Synthetic_Model.zip");
    const contents = spawnSync("/usr/bin/unzip", ["-Z1", archive], { encoding: "utf8" });
    assert.equal(contents.status, 0, first.stderr + first.stdout + contents.stderr);
    assert.match(first.stdout, /Using \/usr\/bin\/zip and \/usr\/bin\/unzip/);
    assert.deepEqual(contents.stdout.trim().split("\n").sort(), filenames);
    for (const filename of filenames) {
        const file = spawnSync("/usr/bin/unzip", ["-p", archive, filename], { encoding: "utf8" });
        assert.equal(file.status, 0, file.stderr);
        assert.equal(file.stdout, bytes);
    }
    const original = fs.readFileSync(archive);
    assert.equal(fs.readFileSync(calls, "utf8"), "file\nfile\n");

    const resumed = run();
    assert.equal(resumed.status, 0, resumed.stderr + resumed.stdout);
    assert.equal(fs.readFileSync(calls, "utf8"), "file\nfile\n");
    assert.deepEqual(fs.readFileSync(archive), original);
});
