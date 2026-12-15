const fs = require("node:fs");
const path = require("node:path");
const { writePrivateRecord } = require("./desktop-credential-store");

const MAX_LEDGER_BYTES = 16 * 1024 * 1024;

function createDownloadHistory(folderGrants) {
    // The ledger lives INSIDE the granted workspace folder (not its parent):
    // the picker authorizes the workspace, so the history must stay inside
    // that grant to be writable, and it survives creator-folder deletion
    // because creator folders live under <workspace>/stl_files/.
    function downloadLedgerPath(basePath, scope) {
        const cleaned = basePath.replace(/[\\/]+$/, "");
        const stem = path.basename(cleaned).replace(/_\d+$/, "");
        if (!stem || !path.basename(cleaned)) {
            return null;
        }
        return { dir: path.join(cleaned, "_downloaded"), file: path.join(cleaned, "_downloaded", `${stem}${scope ? "." + scope : ""}.json`), stem };
    }

    function readDownloadLedger(loc) {
        const target = folderGrants.requirePath(loc.file, { kind: "file", missing: true });
        if (!target.exists) return { ids: [], legacyIds: [] };
        const ledger = JSON.parse(folderGrants.readText(loc.file, MAX_LEDGER_BYTES));
        const legacy = Array.isArray(ledger) || ledger?.version === undefined;
        const validIds = (ids) => Array.isArray(ids) && ids.every((id) =>
            /^\d+$/.test(String(id)) && Number.isSafeInteger(Number(id)) && Number(id) > 0);
        const ids = Array.isArray(ledger) ? ledger : ledger?.ids;
        const legacyIds = legacy ? ids : ledger.legacyIds ?? [];
        if (!validIds(ids) || !validIds(legacyIds) || (!legacy && ledger.version !== 1)) {
            throw new Error("Invalid download history.");
        }
        return { ids: legacy ? [] : ids.map(Number), legacyIds: legacyIds.map(Number) };
    }

    function recordDownloadedIds(rawPayload, scope = "") {
        const payload = rawPayload && typeof rawPayload === "object" ? rawPayload : {};
        const base = typeof payload.basePath === "string" ? payload.basePath.trim() : "";
        const incoming = Array.isArray(payload.ids)
            ? payload.ids.filter((id) => /^\d+$/.test(String(id))).map(Number).filter((id) => Number.isSafeInteger(id) && id > 0)
            : [];

        if (!base) {
            return { ok: false, message: "No folder given." };
        }
        const loc = downloadLedgerPath(base, scope);
        if (!loc) {
            return { ok: false, message: `Could not work out a creator name from ${base}` };
        }

        if (!folderGrants.allow(base, { missing: true }) || !folderGrants.allow(loc.file, { kind: "file", missing: true })) {
            return { ok: false, message: "Authorize the parent workspace folder before recording download history." };
        }

        try {
            const { ids: previous, legacyIds } = readDownloadLedger(loc);
            const ids = [...new Set([...previous, ...incoming])].sort((a, b) => a - b);
            const updated = {
                version: 1,
                creator: loc.stem,
                updated: new Date().toISOString(),
                ids,
                legacyIds
            };
            if (Buffer.byteLength(JSON.stringify(updated, null, 2)) > MAX_LEDGER_BYTES) {
                throw new Error("Updated download history exceeds its read limit.");
            }
            fs.mkdirSync(loc.dir, { recursive: true, mode: 0o700 });
            writePrivateRecord(folderGrants.requirePath(loc.file, { kind: "file", missing: true }).path, updated);
            return { ok: true, total: ids.length, added: ids.length - new Set(previous).size };
        } catch (_error) {
            return { ok: false, message: "Download history could not be read or saved." };
        }
    }

    function scanDownloadedModelIds(rawPayload, scope = "") {
        const payload = rawPayload && typeof rawPayload === "object" ? rawPayload : {};
        const raw = typeof payload.basePath === "string" ? payload.basePath.trim() : "";

        if (!raw) {
            return { ok: false, message: "No folder given." };
        }

        const cleaned = raw.replace(/[\\/]+$/, "");
        const parent = path.dirname(cleaned);
        const stem = path.basename(cleaned).replace(/_\d+$/, "");
        if (!stem) {
            return { ok: false, message: `Could not work out a creator name from ${raw}` };
        }

        if (!folderGrants.allow(cleaned, { missing: true })) {
            return { ok: false, message: "Select an authorized folder before scanning downloads." };
        }
        const roots = folderGrants.allow(cleaned) ? [cleaned] : [];
        // Ledger roots: the batch folder itself plus any granted sibling batch
        // folders of the same creator — each keeps its own ledger inside the
        // workspace, so pointing at any batch folder finds the creator's
        // records.
        const ledgerRoots = new Set([cleaned]);
        try {
            if (folderGrants.allow(parent)) {
                const siblingPattern = new RegExp(
                    "^" + stem.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "(_\\d+)?$"
                );
                for (const entry of fs.readdirSync(parent, { withFileTypes: true })) {
                    if (entry.isDirectory() && siblingPattern.test(entry.name)) {
                        const sibling = path.join(parent, entry.name);
                        if (sibling !== cleaned && folderGrants.allow(sibling)) {
                            ledgerRoots.add(sibling);
                            roots.push(sibling);
                        }
                    }
                }
            }
        } catch (err) {
            return { ok: false, message: `Could not read ${parent}: ${String(err && err.message ? err.message : err)}` };
        }

        const ids = new Set();
        let incomplete = 0;

        for (const root of roots) {
            const stl = path.join(root, "stl_files");
            let entries = [];
            try {
                if (!folderGrants.allow(stl)) {
                    continue;
                }
                entries = fs.readdirSync(stl, { withFileTypes: true });
            } catch (err) {
                continue;
            }

            for (const entry of entries) {
                if (!entry.isDirectory() || !folderGrants.allow(path.join(stl, entry.name))) {
                    continue;
                }
                const m = /^(\d+)_/.exec(entry.name);
                if (!m) {
                    continue;
                }
                let hasArchive = false;
                try {
                    hasArchive = fs
                        .readdirSync(path.join(stl, entry.name))
                        .some((f) => f.toLowerCase().endsWith(".zip"));
                } catch (err) {
                    hasArchive = false;
                }
                if (hasArchive) {
                    ids.add(parseInt(m[1], 10));
                } else {
                    incomplete += 1;
                }
            }
        }

        // The ledger covers everything already uploaded and deleted; the folders
        // cover anything downloaded before the ledger existed, or restored by hand.
        const onDisk = [...ids].sort((a, b) => a - b);
        // Union the ledgers of every granted batch folder of this creator.
        let fromLedger = [];
        let ledgerError = false;
        for (const ledgerRoot of ledgerRoots) {
            const loc = downloadLedgerPath(ledgerRoot, scope);
            if (!loc) {
                continue;
            }
            try {
                fromLedger.push(...readDownloadLedger(loc).ids);
            } catch (_error) {
                ledgerError = true;
            }
        }
        const completed = scope ? new Set(fromLedger) : new Set([...onDisk, ...fromLedger]);

        return {
            ok: true,
            stem,
            folders: roots.map((r) => path.basename(r)).sort(),
            ids: [...completed].sort((a, b) => a - b),
            ledgerError,
            onDiskCount: onDisk.length,
            ledgerCount: fromLedger.length,
            incomplete
        };
    }

    return { scanDownloadedModelIds, recordDownloadedIds };
}

module.exports = { createDownloadHistory };
