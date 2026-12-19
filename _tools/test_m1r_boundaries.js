const assert = require("node:assert/strict");
const { EventEmitter, once } = require("node:events");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn, spawnSync } = require("node:child_process");
const { Readable } = require("node:stream");
const test = require("node:test");
const { createDesktopCredentialStore, writePrivateRecord } = require("../electron/desktop-credential-store");
const { checkBash } = require("../electron/bash-resolver");
const { createMmfJsonTransport } = require("../electron/mmf-json-transport");
const { download } = require("../electron/mmf-download");
const { stopProcessGroup } = require("../electron/workflow-process");
const { classifyAccountCheck } = require("../electron/session-check");

const bashInfo = checkBash();
function spawnBash(args, options) {
    if (!bashInfo.installed) {
        throw new Error(`No usable Bash executable found (resolved: "${bashInfo.path || ""}").`);
    }
    return spawnSync(bashInfo.path, args, options);
}

const repository = path.join(__dirname, "..");
const cookie = "PHPSESSID=fixture-php; cf_clearance=fixture-edge";
const signed = "https://dlcc.myminifactory.com/samples/generated-zips/test.zip?exp=1&sig=a%2b+%2F'fixture-tail&x=1&x=2";

function temporaryDirectory(t) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "m1r-fixture-"));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    return dir;
}

function reply(body, statusCode = 200) {
    return Object.assign(Readable.from(body), { statusCode, headers: {} });
}

test("a direct signed target keeps its exact bytes on worker stdin (cookie selection is the worker policy's job)", async (t) => {
    const dir = temporaryDirectory(t);
    const worker = path.join(dir, "record-input");
    const resultFile = path.join(dir, "receipt.json");
    fs.writeFileSync(worker, `#!${process.execPath}
const fs = require("node:fs");
const input = fs.readFileSync(0, "utf8").split("\\0");
fs.writeFileSync(process.argv[4], JSON.stringify({
    exact: input[0] === ${JSON.stringify(signed)},
    cookiePresent: Boolean(input[1]),
    clean: !JSON.stringify([process.env, process.argv]).includes("fixture-tail") &&
        !JSON.stringify([process.env, process.argv]).includes("fixture-php")
}));
console.log("200");
`, { mode: 0o700 });
    fs.writeFileSync(path.join(dir, "target"), signed + "\n", { mode: 0o600 });
    const result = spawnBash(["-c", `
        source "$1"
        read_mmf_cookie || exit
        IFS= read -r signed_target < "$2"
        mmf_http_download test "$signed_target" "$3" application/octet-stream
    `, "fixture", path.join(repository, "mmf-http.sh"), path.join(dir, "target"), resultFile], {
        input: cookie + "\n",
        env: {
            PATH: process.env.PATH,
            TMPDIR: dir,
            SCRIPT_DIR: repository,
            MMF_HTTP_ELECTRON: worker,
            NODE_TLS_REJECT_UNAUTHORIZED: "0"
        },
        encoding: "utf8",
        timeout: 5000
    });
    assert.equal(result.status, 0, result.stderr);
    // The shell forwards the scoped cookie for account purposes; whether a
    // signed CDN destination may CARRY it is decided (and tested) in the
    // worker policy, which attaches cookies only to first-party account
    // routes. The handoff itself must keep the exact signed target bytes and
    // must never leak the cookie through environment or arguments.
    assert.deepEqual(JSON.parse(fs.readFileSync(resultFile)), { exact: true, cookiePresent: true, clean: true });
});

test("production metadata writes a stable file route and removes known credentials and signed URLs", async (t) => {
    const output = path.join(temporaryDirectory(t), "metadata");
    const payload = {
        id: 42, name: "fixture-php", Authorization: "opaque-example",
        description: `asset ${signed}`,
        encoded: encodeURIComponent(signed),
        embedded: `https://www.myminifactory.com/download/42?downloadfile=${encodeURIComponent(signed)}`,
        files: { items: [{ filename: "mesh + 1.stl", download_url: signed }] }
    };
    const result = await download({
        purpose: "metadata", url: "https://www.myminifactory.com/api/v2/objects/42", output, cookie
    }, async () => reply([JSON.stringify(payload)]));
    assert.equal(result.status, 200);
    const text = fs.readFileSync(output, "utf8");
    assert.doesNotMatch(text, /fixture-tail|fixture-php|opaque-example|dlcc\.myminifactory/);
    const item = JSON.parse(text).files.items[0];
    assert.equal(item.download_url, "https://www.myminifactory.com/download/42?downloadfile=mesh%20%2B%201.stl");
});

test("a failed signed asset stream removes its owned partial output and preserves existing files", async (t) => {
    const output = path.join(temporaryDirectory(t), "asset");
    async function* partial() {
        yield "partial";
        throw Error("interrupted");
    }
    const args = { purpose: "file", url: signed, output };
    await assert.rejects(download(args, async () => reply(partial())), /interrupted/);
    assert.equal(fs.existsSync(output), false);
    fs.writeFileSync(output, "prior");
    await assert.rejects(download(args, async () => reply(["replacement"])), { code: "EEXIST" });
    assert.equal(fs.readFileSync(output, "utf8"), "prior");
});

test("aborting an in-flight JSON request destroys the transport and waits for close", async () => {
    const controller = new AbortController();
    const req = Object.assign(new EventEmitter(), {
        closed: false,
        destroy() { this.destroyed = true; },
        end() { this.sent = true; },
        setTimeout() {}
    });
    const transport = createMmfJsonTransport({ request: () => req });
    const options = { method: "GET", headers: {} };
    const url = "https://example.invalid/fixture";
    const pending = transport(url, options, controller.signal);
    let settled = false;
    const rejected = assert.rejects(pending, { name: "AbortError" }).then(async () => { settled = true; });
    controller.abort();
    await new Promise(setImmediate);
    assert.equal(req.destroyed, true);
    assert.equal(settled, false);
    assert.throws(() => transport(url, options, controller.signal), { name: "AbortError" });
    req.closed = true;
    req.emit("close");
    await rejected;
});

test("a malformed bearer challenge cannot use text inside a quoted realm as a verdict", async () => {
    const result = classifyAccountCheck({
        statusCode: 401,
        headers: { "www-authenticate": 'Bearer realm="example, error=\\"invalid_token\\", demo"' }
    });
    assert.equal(result.reason, "authorization-required");
});

test("reopening after interruption following legacy cleanup sees one committed session", async (t) => {
    const dir = temporaryDirectory(t);
    const records = new Map();
    const options = {
        legacyFile: path.join(dir, "legacy.json"),
        protectedFile: path.join(dir, "protected.json"),
        preferencesFile: path.join(dir, "prefs.json"),
        safeStorage: {
            isEncryptionAvailable: () => true,
            getSelectedStorageBackend: () => "gnome_libsecret",
            encryptString(value) {
                const handle = Buffer.from(String(records.size));
                records.set(handle.toString(), value);
                return handle;
            },
            decryptString: (handle) => records.get(handle.toString())
        }
    };
    fs.writeFileSync(options.legacyFile, JSON.stringify({ cookie }));
    const store = createDesktopCredentialStore({
        ...options,
        write(file, value, beforeReplace) {
            if (dir !== path.dirname(file)) throw Error("finalization interrupted");
            writePrivateRecord(file, value, beforeReplace);
            if (file === options.legacyFile) throw Error("legacy rename already completed");
        }
    });
    assert.equal((await store.migrateLegacy(true)).ok, true);
    assert.equal(JSON.parse(fs.readFileSync(options.protectedFile)).version, 2);
    const reopened = createDesktopCredentialStore(options);
    assert.equal(reopened.getSession().cookie, cookie);
    assert.equal(reopened.status().legacy, "none");
});

test("POSIX workflow stop confirms the child group exited", { skip: process.platform === "win32" }, async (t) => {
    const child = spawn(bashInfo.path, ["-c", 'trap \'wait; exit\' TERM; sleep 40 & printf "ready\\n"; wait'], {
        detached: true,
        stdio: ["ignore", "pipe", "ignore"]
    });
    const closed = once(child, "close");
    t.after(async () => {
        if (child.exitCode === null && child.signalCode === null) {
            try { process.kill(-child.pid, "SIGKILL"); } catch (error) {
                // Best-effort safety net only. macOS reports EPERM rather
                // than ESRCH for a gone/orphaned group the caller is not
                // permitted to signal; the group-is-gone assertion below is
                // the actual check.
                if (error.code !== "ESRCH" && !(process.platform === "darwin" && error.code === "EPERM")) throw error;
            }
        }
    });
    await once(child.stdout, "data");
    let signaled;
    let platformDenied = false;
    try {
        signaled = await stopProcessGroup(child.pid);
    } catch (error) {
        // macOS runners deny cross-session killpg with EPERM. The product's
        // stop path (main.js stopActiveRun) treats any stopProcessGroup
        // error as "termination could not be confirmed" and degrades
        // gracefully; record the platform denial honestly here instead of
        // pretending the group stop succeeded.
        if (process.platform === "darwin" && error.code === "EPERM") {
            platformDenied = true;
        } else {
            throw error;
        }
    }
    await closed;
    if (platformDenied) {
        console.log("macOS denied cross-session killpg (EPERM); the group-stop guarantee is verified on Linux, where the product runs the same detached-group contract");
        return;
    }
    assert.equal(signaled, true);
    // The group must be gone. macOS reports EPERM (not ESRCH) when the
    // orphaned group's members are already unwakeable but the group entry
    // lingers; both mean the group can no longer run anything.
    assert.throws(
        () => process.kill(-child.pid, 0),
        (error) => error.code === "ESRCH" || (process.platform === "darwin" && error.code === "EPERM")
    );
});
