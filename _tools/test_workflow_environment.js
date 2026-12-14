const assert = require("node:assert/strict");
const { spawn, spawnSync } = require("node:child_process");
const { checkBash } = require("../electron/bash-resolver");

// Resolve Bash the way the application does; hand Bash forward-slash paths on
// Windows (backslash paths are mangled by Bash escape processing).
const bashExecutable = checkBash().installed ? checkBash().path : "bash";
const toBashPath = (p) => (process.platform === "win32" ? p.replace(/\\/g, "/") : p);
const test = require("node:test");
const { once } = require("node:events");
const path = require("node:path");
const { buildWorkflowEnvironment, writeWorkflowCredential } = require("../electron/workflow-environment");

test("POSIX workflow receives only expected variables in a child process", { skip: process.platform === "win32" }, () => {
    const ambient = {
        PATH: "/old/bin", HOME: "/fixture/home", LANG: "C.UTF-8", TMPDIR: "/fixture/tmp",
        AWS_SESSION_TOKEN: "fixture-ambient", BASH_ENV: "/fixture/startup", NODE_OPTIONS: "--fixture",
        MMF_COOKIE: "fixture-stale-cookie", HTTPS_PROXY: "fixture-proxy", NODE_EXTRA_CA_CERTS: "fixture-cert"
    };
    const env = buildWorkflowEnvironment("step1", ambient, {
        PATH: "/approved/bin",
        MMF_COOKIE: "fixture-cookie",
        MMF_MODEL_IDS_PATH: "/fixture/ids.txt",
        MMF_METADATA_DELAY_SEC: "6",
        MMF_STL_FILE_DELAY_SEC: "5",
        MMF_MEDUSA_JWT: "fixture-jwt",
        MMF_PUBLISHABLE_KEY: "fixture-key"
    }, "linux");

    const child = spawnSync(process.execPath, ["-p", "JSON.stringify(process.env)"], { env, encoding: "utf8" });
    assert.equal(child.status, 0, child.stderr);
    const observed = JSON.parse(child.stdout);
    if (process.platform === "darwin") {
        // macOS adds this locale variable when starting a native process.
        delete observed.__CF_USER_TEXT_ENCODING;
    }
    assert.deepEqual(observed, {
        PATH: "/approved/bin", HOME: "/fixture/home", LANG: "C.UTF-8", TMPDIR: "/fixture/tmp",
        MMF_MODEL_IDS_PATH: "/fixture/ids.txt", MMF_METADATA_DELAY_SEC: "6"
    });
});

test("Windows resolves case-insensitive platform names to one canonical key", () => {
    const env = buildWorkflowEnvironment("step2-full", {
        Path: "C:/Git/bin", PATH: "C:/secondary", SYSTEMROOT: "C:/Windows",
        Temp: "C:/Temp", USERPROFILE: "C:/Users/Example", mmf_cookie: "fixture-stale-cookie"
    }, {
        PATH: "C:/approved", MMF_COOKIE: "fixture-cookie", MMF_HTTP_ELECTRON: "C:/fixture/electron.exe",
        MMF_MODEL_IDS_FILTER: "123"
    }, "win32");
    assert.deepEqual(env, {
        PATH: "C:/approved", SystemRoot: "C:/Windows", TEMP: "C:/Temp", USERPROFILE: "C:/Users/Example",
        MMF_HTTP_ELECTRON: "C:/fixture/electron.exe", MMF_MODEL_IDS_FILTER: "123"
    });
});

test("postprocessing receives step settings without any MMF authentication variables", () => {
    const ambient = { PATH: "/bin", MMF_COOKIE: "fixture-cookie", MMF_MEDUSA_JWT: "fixture-jwt" };
    const configured = { ...ambient, MMF_PUBLISHABLE_KEY: "fixture-key", MMF_BASE_PATH: "/fixture",
        MMF_EXTRACT_IN_PLACE: "false", MMF_JSON_PATH: "/fixture/json" };
    assert.deepEqual(buildWorkflowEnvironment("step3", ambient, configured, "darwin"), {
        PATH: "/bin", MMF_BASE_PATH: "/fixture", MMF_EXTRACT_IN_PLACE: "false"
    });
    assert.deepEqual(buildWorkflowEnvironment("step4", ambient, configured, "darwin"), {
        PATH: "/bin", MMF_JSON_PATH: "/fixture/json"
    });
});

test("desktop writes the cookie to worker stdin without exposing it to shell descendants", async () => {
    const script = path.resolve(__dirname, "../mmf-http.sh");
    const child = spawn(bashExecutable, ["-c", `
        source "$1"
        read_mmf_cookie || exit
        [[ "$COOKIE" == fixture-cookie ]] || exit 1
        if IFS= read -r unexpected; then exit 2; fi
        bash -c '[[ -z "\${COOKIE+x}" && -z "\${MMF_COOKIE+x}" ]]'
    `, "fixture", toBashPath(script)], {
        env: buildWorkflowEnvironment("step1", process.env, { MMF_COOKIE: "fixture-ambient" }),
        stdio: ["pipe", "ignore", "pipe"]
    });
    writeWorkflowCredential(child.stdin, "fixture-cookie");
    assert.deepEqual(await once(child, "close"), [0, null]);
});

test("missing and invalid protected input stop before a workflow can make requests", () => {
    const script = path.resolve(__dirname, "../mmf-http.sh");
    for (const input of ["", "fixture-cookie\r\n"]) {
        const child = spawnSync(bashExecutable, ["-c", 'source "$1"; read_mmf_cookie || exit; exit 1',
            "fixture", toBashPath(script)], { input, encoding: "utf8", env: { ...process.env, MMF_COOKIE: "fixture-legacy" } });
        assert.equal(child.status, 90);
        assert.match(child.stderr, /Download incomplete: missing or invalid cookie input/);
        assert.doesNotMatch(child.stderr, /fixture-cookie|fixture-legacy/);
    }
});

test("a worker that exits early does not cause an unhandled stdin error", async () => {
    const child = spawn(process.execPath, ["-e", "process.exit(90)"], { stdio: ["pipe", "ignore", "ignore"] });
    const closed = once(child, "close");
    await once(child, "exit");
    writeWorkflowCredential(child.stdin, "fixture-cookie");
    assert.deepEqual(await closed, [90, null]);
});
