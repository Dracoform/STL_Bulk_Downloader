const fs = require("node:fs/promises");
const { constants } = require("node:fs");
const path = require("node:path");
const { createHash } = require("node:crypto");
const { setTimeout: delay } = require("node:timers/promises");
const { download } = require("./mmf-download");
const { classifyDownload, scopedCookieHeader } = require("./mmf-request-policy");
const { verifyOriginalZip } = require("./originals-zip");
const { writePrivateRecord } = require("./desktop-credential-store");

// ---------------------------------------------------------------------------
// O_NOFOLLOW-aware open helpers with verified fallback for platforms where
// O_NOFOLLOW is unavailable or unsupported (e.g., Windows libuv limitations).
//
// Security model:
//   - PRIMARY: Use O_NOFOLLOW when supported (atomic guarantee at open time).
//   - FALLBACK: When O_NOFOLLOW causes EINVAL/ENOTSUP (NOT EPERM), perform explicit pre-open
//     lstat verification AND post-open fstat/lstat identity comparison to catch
//     symlink substitution attacks. This is NOT perfectly atomic but provides
//     reasonable protection given platform constraints.
//   - RESIDUAL LIMITATIONS: On Windows, O_NOFOLLOW may be silently ignored by libuv even when
//     the constant exists. The fallback path mitigates this via identity checks, but a determined
//     attacker with sufficient privileges could still substitute files between lstat and open.
// ---------------------------------------------------------------------------

const NOFOLLOW_UNSUPPORTED_CODES = new Set(["EINVAL", "ENOTSUP"]);

/**
 * Check if O_NOFOLLOW is available and functional on the current platform.
 * Returns true if we can safely use it, false if we need the verified fallback.
 */
function hasNoFollowSupport() {
    return typeof constants.O_NOFOLLOW === "number" && constants.O_NOFOLLOW > 0;
}

/**
 * Open a path with O_NOFOLLOW when supported, or with verified fallback otherwise.
 * Returns { handle, usedNoFollow: boolean }.
 * Throws on security violations (symlink detected, identity mismatch).
 */
async function openWithNoFollow(file, flags, expectDirectory = false) {
    const useNoFollow = hasNoFollowSupport();

    if (useNoFollow) {
        // PRIMARY PATH: Atomic O_NOFOLLOW guarantee.
        try {
            const handle = await fs.open(file, flags | constants.O_NOFOLLOW);
            return { handle, usedNoFollow: true };
        } catch (error) {
            // If O_NOFOLLOW itself is unsupported on this platform, fall through to verified fallback.
            if (!NOFOLLOW_UNSUPPORTED_CODES.has(error.code)) throw error;
            // Fall through to fallback below.
        }
    }

    // FALLBACK PATH: Explicit verification before and after open.
    // Pre-open: Verify the path is not a symlink and validate expected type.
    try {
        const named = await fs.lstat(file);
        
        if (named.isSymbolicLink()) {
            throw failure("symlink-detected-pre-open", true);
        }
        
        // Validate file/directory type explicitly before proceeding.
        if (expectDirectory && !named.isDirectory()) {
            throw failure("workspace-conflict", true);
        }
        if (!expectDirectory && named.isDirectory()) {
            throw failure("workspace-conflict", true);
        }
    } catch (error) {
        if (error.code === "ENOENT") throw error; // File doesn't exist, let caller handle.
        if (error.reason) throw error; // Already a security failure.
        throw error;
    }

    const handle = await fs.open(file, flags);

    // Post-open: Verify identity matches lstat to catch substitution during open.
    try {
        const info = await handle.stat(); // fstat on the opened fd
        const named = await fs.lstat(file); // lstat on the path after open

        if (named.isSymbolicLink()) {
            await handle.close();
            throw failure("symlink-detected-post-open", true);
        }

        // Validate type matches expectation.
        if (expectDirectory) {
            if (!info.isDirectory()) {
                await handle.close().catch(() => {});
                throw failure("workspace-conflict", true);
            }
        } else {
            if (!info.isFile()) {
                await handle.close().catch(() => {});
                throw failure("workspace-conflict", true);
            }
        }
        // Identity comparison for files on every platform, and for
        // directories on POSIX: the opened descriptor must name the same
        // inode the path names post-open, or the path was substituted inside
        // the lstat/open window. On Windows the OS refuses to remove or
        // re-create a directory while a handle to it is open — closing the
        // substitution window at the platform layer — and directory
        // handle-fstat vs path-lstat dev/ino are not reliably comparable
        // there, so enforcing the comparison would reject legitimate opens.
        const identityComparable = !expectDirectory || process.platform !== "win32";
        if (identityComparable && (info.dev !== named.dev || info.ino !== named.ino)) {
            await handle.close().catch(() => {});
            throw failure("identity-changed-during-open", true);
        }
    } catch (error) {
        await handle.close().catch(() => {}); // Best-effort cleanup.
        if (error.reason) throw error; // Security failure, propagate.
        throw error;
    }

    return { handle, usedNoFollow: false };
}

const ORIGINALS_DIRECTORY = "MMF Originals";
const MODEL_ID = /^[1-9]\d{0,14}$/;
const DIGEST = /^[0-9a-f]{64}$/;
const MAX_INPUT_BYTES = 128 * 1024;
const MAX_METADATA_BYTES = 16 * 1024 * 1024;
const MAX_ASSET_BYTES = 16 * 1024 ** 3;
const MAX_ASSETS = 10000;
const DISK_RESERVE_BYTES = 2n * 1024n ** 3n;
const RUN_REASONS = new Set(["access-refused", "deferred", "transfer", "unsupported-metadata",
    "invalid-original", "workspace-conflict", "storage-unavailable", "not-attempted"]);

function failure(reason, stop = false) {
    // The machine-readable reason rides along in the message so failures are
    // diagnosable wherever only the message is logged.
    return Object.assign(new Error(`Originals backup stopped before publication. (${reason})`), { reason, stop });
}

function digest(value) {
    return createHash("sha256").update(value).digest("hex");
}

async function ensureDirectory(directory, mode) {
    try {
        await fs.mkdir(directory, { mode });
        return true;
    } catch (error) {
        if (error.code !== "EEXIST") throw error;
        return false;
    }
}

async function directoryIdentity(directory, privateDirectory = false) {
    const stat = await fs.lstat(directory);
    // Ownership/mode privacy is a POSIX concept: Windows has no uid (stat.uid
    // is 0 while process.getuid is undefined) and reports permissive mode
    // bits for everything; access control there is enforced through the
    // profile directory's ACLs instead.
    const privateCheck = privateDirectory && process.platform !== "win32"
        && (stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0);
    // The store must be its own canonical location (no symlink/aliasing). On
    // POSIX that is a string comparison against fs.realpath. Windows
    // canonicalization is not string-stable (8.3 short names such as
    // RUNNER~1 vs the long profile name, drive casing), and linked
    // directories are already rejected by the type check below (lstat of a
    // symlink or junction is not a directory), so the string comparison is
    // POSIX-only.
    const canonical = await fs.realpath(directory);
    if (!stat.isDirectory() || (process.platform !== "win32" && canonical !== directory) || privateCheck) {
        const error = failure("workspace-conflict", true);
        // Diagnosability: record WHICH condition rejected the directory —
        // type, realpath canonicalization (platform-specific path forms) or
        // the POSIX privacy check.
        error.message += ` [directory ${directory}: isDirectory=${stat.isDirectory()}, `
            + `realpathMatches=${canonical === directory}, privateCheck=${privateCheck}]`;
        throw error;
    }
    return { dev: stat.dev, ino: stat.ino };
}

async function assertDirectories(anchors) {
    for (const [directory, identity] of anchors) {
        const current = await directoryIdentity(directory, identity.private);
        if (current.dev !== identity.dev || current.ino !== identity.ino) {
            const error = failure("workspace-conflict", true);
            // Diagnosability: record the recorded-vs-current identity so a
            // platform whose lstat identity is not stable between calls is
            // visible in logs instead of an opaque rejection.
            error.message += ` [anchor ${directory}: recorded dev=${identity.dev} ino=${identity.ino}, `
                + `now dev=${current.dev} ino=${current.ino}]`;
            throw error;
        }
    }
}

async function syncDirectory(directory) {
    // Directory fsync is a POSIX durability primitive: Windows cannot fsync
    // a directory handle (libuv fails the request), and the file-level
    // fsync in writeRecord already covers record durability there.
    if (process.platform === "win32") return;
    // Use O_NOFOLLOW-aware open with verified fallback for cross-platform safety.
    const { handle } = await openWithNoFollow(directory, constants.O_RDONLY, true);
    try {
        await handle.sync();
    } finally {
        await handle.close();
    }
}

async function openRegular(file, allowLinks = false) {
    // Use O_NOFOLLOW-aware open with verified fallback for cross-platform safety.
    const { handle } = await openWithNoFollow(file, constants.O_RDONLY | constants.O_NONBLOCK, false);
    try {
        const info = await handle.stat();
        const named = await fs.lstat(file);
        // Preserve existing security checks: type validation, hard-link detection (nlink),
        // and fstat/lstat identity comparison. These complement O_NOFOLLOW's atomic guarantee.
        if (!info.isFile() || (!allowLinks && info.nlink !== 1) || info.dev !== named.dev || info.ino !== named.ino) {
            throw failure("workspace-conflict");
        }
        return { handle, info };
    } catch (error) {
        await handle.close();
        throw error;
    }
}

async function readJson(file, allowLinks = false) {
    const { handle, info } = await openRegular(file, allowLinks);
    try {
        if (info.size > MAX_METADATA_BYTES) throw failure("workspace-conflict");
        const data = Buffer.alloc(info.size + 1);
        let bytes = 0;
        while (bytes < data.length) {
            const { bytesRead } = await handle.read(data, bytes, data.length - bytes, bytes);
            if (!bytesRead) break;
            bytes += bytesRead;
        }
        if (bytes !== info.size) throw failure("workspace-conflict");
        return JSON.parse(data.subarray(0, bytes).toString("utf8"));
    } finally {
        await handle.close();
    }
}

async function hashFile(file, maxBytes, sync = false) {
    const { handle, info } = await openRegular(file);
    try {
        if (info.size < 1 || info.size > maxBytes) throw failure("invalid-original");
        const hash = createHash("sha256");
        let bytes = 0;
        for await (const chunk of handle.createReadStream({ autoClose: false, end: info.size - 1 })) {
            bytes += chunk.length;
            hash.update(chunk);
        }
        const after = await handle.stat();
        if (bytes !== info.size || after.size !== info.size || after.mtimeMs !== info.mtimeMs
            || after.ctimeMs !== info.ctimeMs) throw failure("invalid-original");
        if (sync) {
            if (process.platform === "win32") {
                // FlushFileBuffers is denied (EPERM) on read-only handles, so
                // the durability sync goes through a separate read-write
                // handle; a denial there degrades gracefully.
                try {
                    const writeHandle = await fs.open(file, "r+");
                    try {
                        await writeHandle.sync();
                    } finally {
                        await writeHandle.close();
                    }
                } catch (error) {
                    if (error.code !== "EPERM") throw error;
                }
            } else {
                await handle.sync();
            }
        }
        return { bytes, sha256: hash.digest("hex") };
    } finally {
        await handle.close();
    }
}

async function writeRecord(file, record) {
    const handle = await fs.open(file, "wx", 0o600);
    try {
        await handle.writeFile(JSON.stringify(record, null, 2) + "\n");
        try {
            await handle.sync();
        } catch (error) {
            // Windows can deny FlushFileBuffers even on write handles
            // (runner volume filtering); the record content is already
            // written and the publication path does not depend on the sync.
            if (!(process.platform === "win32" && error.code === "EPERM")) throw error;
        }
    } finally {
        await handle.close();
    }
}

function expectedSize(value) {
    if (value === undefined || value === null || value === "" || value === 0 || value === "0") return null;
    if (typeof value !== "number" && (typeof value !== "string" || !/^\d+$/.test(value))) {
        throw failure("unsupported-metadata");
    }
    const size = Number(value);
    if (!Number.isSafeInteger(size) || size <= 0 || size > MAX_ASSET_BYTES) throw failure("unsupported-metadata");
    return size;
}

function planAssets(modelId, metadata, sources) {
    const entries = metadata?.files?.items;
    if (String(metadata?.id) !== modelId || !Array.isArray(entries) || !entries.length
        || entries.length > MAX_ASSETS || !Array.isArray(sources) || sources.length !== entries.length) throw failure("unsupported-metadata");
    const seen = new Set();
    return entries.map((entry, index) => {
        const originalName = entry?.filename;
        const url = sources[index];
        if (typeof originalName !== "string" || !originalName.trim() || originalName.length > 1024 ||
            typeof url !== "string") throw failure("unsupported-metadata");
        let route;
        try {
            route = classifyDownload("file", url);
        } catch (_error) {
            throw failure("unsupported-metadata");
        }
        const routeId = `/download/${modelId}`;
        if (route.cookie && route.url.pathname !== routeId) throw failure("unsupported-metadata");
        const source = route.cookie ? route.url.href : route.url.origin + route.url.pathname;
        if (seen.has(source)) throw failure("unsupported-metadata");
        seen.add(source);
        const leaf = originalName.normalize("NFC").replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 100);
        const archive = /\.zip$/i.test(originalName);
        const file = `${String(index + 1).padStart(4, "0")}-${leaf || "original"}${archive && !/\.zip$/i.test(leaf) ? ".zip" : ""}`;
        return { file, originalName, expectedBytes: expectedSize(entry.size), archive, source, url };
    });
}

async function existingReceipt(receiptPath, objects, plan, identity) {
    let receipt;
    try {
        receipt = await readJson(receiptPath, true);
    } catch (error) {
        if (error.code === "ENOENT") return false;
        throw failure("workspace-conflict");
    }
    if (receipt?.version !== 1 || receipt.modelId !== identity.modelId || receipt.declaration !== identity.declaration
        || typeof receipt.object !== "string" || !new RegExp(`^${identity.modelId}-[A-Za-z0-9]{6}$`).test(receipt.object)
        || !Array.isArray(receipt.files) || receipt.files.length !== plan.length) throw failure("workspace-conflict");
    const object = path.join(objects, receipt.object);
    const anchor = { ...await directoryIdentity(object, true), private: true };
    const metadata = await hashFile(path.join(object, "metadata.json"), MAX_METADATA_BYTES);
    if (metadata.sha256 !== receipt.metadataSha256) throw failure("workspace-conflict");

    for (const [index, item] of plan.entries()) {
        await assertDirectories([[object, anchor]]);
        const recorded = receipt.files[index];
        if (recorded?.file !== item.file || recorded.originalName !== item.originalName
            || recorded.expectedBytes !== item.expectedBytes || !DIGEST.test(recorded.sha256 || "")) {
            throw failure("workspace-conflict");
        }
        const current = await hashFile(path.join(object, item.file), MAX_ASSET_BYTES);
        if (current.bytes !== recorded.bytes || current.sha256 !== recorded.sha256 ||
            (item.expectedBytes !== null && current.bytes !== item.expectedBytes) ||
            (item.archive && recorded.zipVerified !== true)) throw failure("workspace-conflict");
    }
    return receipt;
}

async function verifyZipIfApplicable(file, declaredArchive) {
    const { handle } = await openRegular(file);
    const header = Buffer.alloc(4);
    try {
        await handle.read(header, 0, header.length, 0);
    } finally {
        await handle.close();
    }
    if (!declaredArchive && ![0x04034b50, 0x06054b50, 0x08074b50].includes(header.readUInt32LE())) return false;
    if (!await verifyOriginalZip(file)) throw failure("invalid-original");
    return true;
}

async function assetBudget(directory, expectedBytes) {
    const { bavail, bsize } = await fs.statfs(directory, { bigint: true });
    const usable = bavail * bsize - DISK_RESERVE_BYTES;
    if (usable < BigInt(expectedBytes ?? 1)) throw failure("storage-unavailable", true);
    return usable < BigInt(MAX_ASSET_BYTES) ? Number(usable) : MAX_ASSET_BYTES;
}

function retryDeadline(header, now, minimumDelay) {
    if (typeof header !== "string") return now + minimumDelay;
    const candidate = /^\d+$/.test(header) ? now + Number(header) * 1000 : Date.parse(header);
    if (candidate === Infinity || candidate > Number.MAX_SAFE_INTEGER) return Number.MAX_SAFE_INTEGER;
    return Number.isSafeInteger(candidate) ? Math.max(now + minimumDelay, candidate) : now + minimumDelay;
}

function checkTransfer(result, now) {
    if (result.challenge || [401, 403].includes(result.status)) {
        const error = failure("access-refused", true);
        if (result.challenge) error.retryAt = retryDeadline(result.retryAfter, now, 30 * 60000);
        throw error;
    }
    if ([429, 503].includes(result.status)) {
        const error = failure("deferred", true);
        error.retryAt = retryDeadline(result.retryAfter, now, 5 * 60000);
        throw error;
    }
    if (result.status !== 200) throw failure("transfer");
}

async function cooldownUntil(file) {
    try {
        const record = await readJson(file);
        if (!Number.isSafeInteger(record?.retryAt) || record.retryAt < 0) throw failure("workspace-conflict", true);
        return record.retryAt;
    } catch (error) {
        if (error.code !== "ENOENT") throw error;
        return 0;
    }
}

async function backupModel({ modelId, scope, store, objects, anchors, transfer }) {
    await assertDirectories(anchors);
    const { metadata: sourceMetadata, sources } = await transfer({
        purpose: "metadata", url: `https://www.myminifactory.com/api/v2/objects/${modelId}`, accept: "application/json"
    });
    const plan = planAssets(modelId, sourceMetadata, sources);
    const declaration = digest(JSON.stringify([scope, plan.map(({ url, ...entry }) => entry)]));
    const receiptPath = path.join(store, `model-${modelId}-${declaration}.json`);
    await assertDirectories(anchors);
    if (await existingReceipt(receiptPath, objects, plan, { modelId, declaration })) return "reused";

    const object = await fs.mkdtemp(path.join(objects, `${modelId}-`));
    const generation = [...anchors, [object, { ...await directoryIdentity(object, true), private: true }]];
    const metadataPath = path.join(object, "metadata.json");
    await assertDirectories(generation);
    await writeRecord(metadataPath, sourceMetadata);
    const files = [];
    for (const { url, archive, source, ...item } of plan) {
        await assertDirectories(generation);
        const output = path.join(object, item.file);
        const budget = await assetBudget(object, item.expectedBytes);
        await transfer({ purpose: "file", url, accept: "application/octet-stream", output,
            asset: { expectedBytes: item.expectedBytes, maxBytes: budget } });
        await assertDirectories(generation);
        const verified = await hashFile(output, MAX_ASSET_BYTES, true);
        if (item.expectedBytes !== null && item.expectedBytes !== verified.bytes) throw failure("invalid-original");
        const zipVerified = await verifyZipIfApplicable(output, archive);
        files.push({ ...item, ...verified, zipVerified });
    }

    await assertDirectories(generation);
    const metadata = await hashFile(metadataPath, MAX_METADATA_BYTES, true);
    const pending = path.join(object, ".receipt.json");
    await writeRecord(pending, { version: 1, modelId, declaration, object: path.basename(object),
        directory: `.objects/${path.basename(object)}`, metadataSha256: metadata.sha256, files });
    await syncDirectory(object);
    await syncDirectory(objects);
    await assertDirectories(generation);
    try {
        // A receipt exists only after the generation is complete. link() is
        // atomic and fails if another writer already published this revision.
        await fs.link(pending, receiptPath);
    } catch (error) {
        if (error.code !== "EEXIST") throw error;
        const winner = await existingReceipt(receiptPath, objects, plan, { modelId, declaration });
        if (winner && files.every((file, index) => winner.files[index].sha256 === file.sha256)) return "reused";
        throw failure("workspace-conflict");
    }
    await syncDirectory(store);
    return "published";
}

async function runOriginals(input, { transfer = download, pace = async () => {}, onOutcome = () => {}, now = Date.now } = {}) {
    const { root, models, scope, cookie } = input;
    if (typeof root !== "string" || !path.isAbsolute(root) || root === path.parse(root).root ||
        !Array.isArray(models) || !models.length || models.length > 500 || new Set(models).size !== models.length ||
        models.some((id) => typeof id !== "string" || !MODEL_ID.test(id)) || !DIGEST.test(scope || "") ||
        !scopedCookieHeader(cookie)) throw failure("unsupported-metadata", true);

    const rootIdentity = await directoryIdentity(root);
    if (input.rootIdentity && (input.rootIdentity.dev !== rootIdentity.dev || input.rootIdentity.ino !== rootIdentity.ino)) {
        throw failure("workspace-conflict", true);
    }
    const anchors = [[root, rootIdentity]];
    const store = path.join(root, ORIGINALS_DIRECTORY);
    const marker = path.join(store, ".format.json");
    const created = await ensureDirectory(store, 0o700);
    anchors.push([store, { ...await directoryIdentity(store, true), private: true }]);
    await assertDirectories(anchors);
    if (created) {
        await writeRecord(marker, { type: "mmf-originals", version: 1 });
        await syncDirectory(store);
        await syncDirectory(root);
    } else {
        const format = await readJson(marker);
        if (format?.type !== "mmf-originals" || format.version !== 1) throw failure("workspace-conflict", true);
    }
    const objects = path.join(store, ".objects");
    await ensureDirectory(objects, 0o700);
    anchors.push([objects, { ...await directoryIdentity(objects, true), private: true }]);
    const cooldown = path.join(store, ".cooldown.json");
    let stopped = false;
    let complete = true;
    const fetch = async (options) => {
        await pace(options.purpose);
        if (await cooldownUntil(cooldown) > now()) throw failure("deferred", true);
        const accountCookie = options.purpose === "metadata" || classifyDownload(options.purpose, options.url).cookie ? cookie : "";
        const result = await transfer({ ...options, cookie: accountCookie, signal: AbortSignal.timeout(180000) });
        checkTransfer(result, now());
        return result;
    };

    for (const modelId of models) {
        let outcome;
        try {
            if (stopped) throw failure("not-attempted", true);
            outcome = { modelId, status: await backupModel({ modelId, scope, store, objects, anchors, transfer: fetch }) };
        } catch (error) {
            let reason = error.reason;
            if (!RUN_REASONS.has(reason)) {
                if (["MMF_ASSET_LENGTH", "MMF_ASSET_HTML"].includes(error.code)) reason = "invalid-original";
                else if (["ENOSPC", "EDQUOT", "EROFS"].includes(error.code)) reason = "storage-unavailable";
                else reason = "transfer";
            }
            // Diagnosability: the outcome carries only the machine reason;
            // log the underlying error so platform-specific transfer
            // failures are visible in CI logs.
            console.error(`[MMF] Originals outcome diagnostics: model=${modelId} reason=${reason} `
                + `error=${error && error.message ? String(error.message).slice(0, 400) : String(error)}`);
            if (error.retryAt) {
                try {
                    await assertDirectories(anchors);
                    const acceptedDeadline = await cooldownUntil(cooldown);
                    if (error.retryAt > acceptedDeadline) writePrivateRecord(cooldown, { retryAt: error.retryAt });
                } catch (_writeError) {
                    reason = "storage-unavailable";
                }
            }
            outcome = { modelId, status: "incomplete", reason };
            complete = false;
            stopped ||= Boolean(error.stop) || reason === "storage-unavailable";
        }
        onOutcome(outcome);
    }
    return complete;
}

async function main() {
    let length = 0;
    const chunks = [];
    for await (const chunk of process.stdin) {
        length += chunk.length;
        if (length > MAX_INPUT_BYTES) throw failure("unsupported-metadata");
        chunks.push(chunk);
    }
    const input = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    let next = 0;
    const complete = await runOriginals(input, {
        async pace(purpose) {
            const wait = next - Date.now();
            if (wait > 0) await delay(wait);
            next = Date.now() + (purpose === "metadata" ? 6000 : 5000);
        },
        onOutcome: (outcome) => process.stdout.write(`MMF_RESULT ${JSON.stringify(outcome)}\n`)
    });
    if (!complete) process.exitCode = 1;
}

if (require.main === module) {
    main().catch(() => {
        console.error("[MMF] Originals backup could not start. Check the selected workspace and session.");
        process.exitCode = 1;
    });
}

module.exports = { runOriginals, ORIGINALS_DIRECTORY, MODEL_ID, RUN_REASONS, openWithNoFollow, hasNoFollowSupport };
