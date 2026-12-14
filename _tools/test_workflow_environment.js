const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const test = require("node:test");
const { buildWorkflowEnvironment } = require("../electron/workflow-environment");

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
        MMF_COOKIE: "fixture-cookie", MMF_MODEL_IDS_PATH: "/fixture/ids.txt", MMF_METADATA_DELAY_SEC: "6"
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
        MMF_COOKIE: "fixture-cookie", MMF_HTTP_ELECTRON: "C:/fixture/electron.exe", MMF_MODEL_IDS_FILTER: "123"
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
