// Persistent workspace authorization.
//
// The folder picker grants an in-memory folder grant; this module persists the
// grant's path and filesystem identity (device id + inode) so that later app
// starts can re-authorize the SAME folder after revalidation. No secrets are
// stored — only a path and identity numbers. Restored grants only apply when
// the folder still resolves to the same canonical path and identity, is a
// real directory, is writable, and passes the tree safety check (no links).
const fs = require("node:fs");
const path = require("node:path");

const MAX_PERSISTED_WORKSPACES = 5;

function createWorkspaceGrantPersistence({ filePath, folderGrants, onSkip }) {
    function readStore() {
        try {
            const raw = fs.readFileSync(filePath, "utf8");
            const parsed = JSON.parse(raw);
            return Array.isArray(parsed?.workspaces) ? parsed : null;
        } catch (_error) {
            return null;
        }
    }

    function writeStore(workspaces) {
        const payload = JSON.stringify({ version: 1, workspaces }, null, 2) + "\n";
        fs.writeFileSync(filePath, payload, { encoding: "utf8", mode: 0o600 });
    }

    // Called right after the folder picker granted a folder.
    function persistGrant(physicalPath) {
        try {
            const stat = fs.statSync(physicalPath);
            if (!stat.isDirectory()) {
                return false;
            }
            const entry = {
                path: physicalPath,
                dev: stat.dev,
                ino: stat.ino,
                grantedAt: new Date().toISOString()
            };
            const store = readStore() || { version: 1, workspaces: [] };
            const workspaces = store.workspaces
                .filter((row) => row && row.path !== entry.path)
                .slice(0, MAX_PERSISTED_WORKSPACES - 1);
            workspaces.unshift(entry);
            writeStore(workspaces.slice(0, MAX_PERSISTED_WORKSPACES));
            return true;
        } catch (_error) {
            return false;
        }
    }

    // Revalidates every persisted entry and re-grants the ones that still
    // resolve to the same canonical folder with the same identity, are
    // writable and pass the tree safety check. Returns the restored paths.
    function restoreGrants() {
        const store = readStore();
        if (!store) {
            return [];
        }
        const restored = [];
        const kept = [];
        const skip = (entry, reason) => {
            if (typeof onSkip === "function") onSkip(entry?.path || "(unknown)", reason);
        };
        for (const entry of store.workspaces.slice(0, MAX_PERSISTED_WORKSPACES)) {
            if (!entry || typeof entry.path !== "string") {
                continue;
            }
            try {
                const physical = fs.realpathSync(entry.path);
                // Canonical path must still match (detects renames/moves; the
                // dev/ino identity alone survives renames and must not be the
                // only check). Compare case-insensitively on Windows.
                const sameCanonical = process.platform === "win32"
                    ? physical.toLowerCase() === path.resolve(entry.path).toLowerCase()
                    : physical === path.resolve(entry.path);
                if (!sameCanonical) {
                    skip(entry, "canonical path changed");
                    continue;
                }
                const stat = fs.statSync(physical);
                if (!stat.isDirectory()) {
                    skip(entry, "not a directory");
                    continue;
                }
                if (String(stat.dev) !== String(entry.dev)
                    || String(stat.ino) !== String(entry.ino)) {
                    skip(entry, "folder identity changed (recreated or replaced)");
                    continue;
                }
                try {
                    fs.accessSync(physical, fs.constants.W_OK);
                } catch (_error) {
                    skip(entry, "not writable");
                    continue;
                }
                try {
                    folderGrants.inspectTree(physical, false);
                } catch (error) {
                    skip(entry, `tree safety check failed: ${String(error && error.message ? error.message : error)}`);
                    continue;
                }
                folderGrants.grant(physical);
                restored.push(physical);
                kept.push(entry);
            } catch (_error) {
                skip(entry, "folder is missing");
            }
        }
        if (kept.length !== store.workspaces.length) {
            try {
                writeStore(kept);
            } catch (_error) {
                // Report-only failure; grants already restored.
            }
        }
        return restored;
    }

    return { persistGrant, restoreGrants };
}

module.exports = { createWorkspaceGrantPersistence, MAX_PERSISTED_WORKSPACES };
