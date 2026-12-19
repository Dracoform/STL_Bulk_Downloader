const fs = require("node:fs/promises");
const { spawn } = require("node:child_process");
const path = require("node:path");
const { resolveUnzip } = require("./unzip-resolver");

// Repository root for locating mmf-archive-tools.sh (originals-zip.js lives in electron/).
const SCRIPT_ROOT = path.resolve(__dirname, "..");

const MAX_DIRECTORY_BYTES = 16 * 1024 * 1024;
const MAX_ENTRIES = 20000;
const MAX_EXPANDED_BYTES = 16 * 1024 ** 3;
const END_SIZE = 22;

async function isBoundedZip(path) {
    const handle = await fs.open(path, "r");
    try {
        const { size } = await handle.stat();
        const tail = Buffer.alloc(Math.min(size, END_SIZE + 65535));
        if ((await handle.read(tail, 0, tail.length, size - tail.length)).bytesRead !== tail.length) return false;
        for (let i = tail.length - END_SIZE; i >= 0; i--) {
            if (tail.readUInt32LE(i) !== 0x06054b50 || i + END_SIZE + tail.readUInt16LE(i + 20) !== tail.length) continue;
            const count = tail.readUInt16LE(i + 10);
            const bytes = tail.readUInt32LE(i + 12);
            const offset = tail.readUInt32LE(i + 16);
            const directoryEnd = size - tail.length + i;
            if (tail.readUInt32LE(i + 4) !== 0 || tail.readUInt16LE(i + 8) !== count
                || count > MAX_ENTRIES || bytes > MAX_DIRECTORY_BYTES || offset + bytes !== directoryEnd) return false;
            const directory = Buffer.alloc(bytes);
            if ((await handle.read(directory, 0, bytes, offset)).bytesRead !== bytes) return false;
            let cursor = 0;
            let expanded = 0;
            for (let entry = 0; entry < count; entry++) {
                if (cursor + 46 > bytes || directory.readUInt32LE(cursor) !== 0x02014b50
                    || (directory.readUInt16LE(cursor + 8) & 1) || directory.readUInt16LE(cursor + 34) !== 0
                    || directory.readUInt32LE(cursor + 20) === 0xffffffff) return false;
                const unpacked = directory.readUInt32LE(cursor + 24);
                if (unpacked === 0xffffffff) return false;
                expanded += unpacked;
                if (expanded > MAX_EXPANDED_BYTES) return false;
                cursor += 46 + directory.readUInt16LE(cursor + 28) + directory.readUInt16LE(cursor + 30)
                    + directory.readUInt16LE(cursor + 32);
            }
            return count > 0 && cursor === bytes;
        }
        return false;
    } finally {
        await handle.close();
    }
}

async function verifyOriginalZip(path) {
    if (!await isBoundedZip(path)) return false;
    return new Promise((resolve) => {
        // Resolve unzip executable using portable discovery (env override → bash+mmf-archive-tools.sh → PATH → known roots).
        const unzipPath = resolveUnzip(SCRIPT_ROOT);

        if (!unzipPath) {
            // No unzip found on this system — verification cannot proceed.
            resolve(false);
            return;
        }

        // POSIX keeps the strict minimal environment (fixed system PATH,
        // C locale). Windows needs the parent environment — SystemRoot and
        // friends are required for native children to initialize — and the
        // binary is invoked by ABSOLUTE path, so PATH cannot redirect which
        // executable runs.
        const childEnv = process.platform === "win32"
            ? { ...process.env, LC_ALL: "C" }
            : { PATH: process.env.PATH || "/usr/bin:/bin", LC_ALL: "C" };
        const child = spawn(unzipPath, ["-tqq", path], {
            stdio: "ignore",
            env: childEnv,
            timeout: 60000,
            killSignal: "SIGKILL"
        });
        child.once("error", () => resolve(false));
        child.once("close", (code) => resolve(code === 0));
    });
}

module.exports = { verifyOriginalZip };
