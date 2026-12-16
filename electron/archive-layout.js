// Shared archive-layout resolution for the Electron side.
//
// Mirrors mmf-layout.sh (the bash implementation used by Step 1/Step 2 and
// the migration) so the download history, workspace scanning and workflow
// path defaults can never develop a divergent directory shape.
//
// Layout:
//   <workspace>/models/<Creator Name>/<Model Name>/STL/     (archives + meshes)
//   <workspace>/models/<Creator Name>/<Model Name>/Images/  (preview images)
//   <workspace>/models/<Creator Name>/<Model Name>/model_<id>.json
//   <workspace>/models/_metadata/   (Step-1 working metadata)
//   <workspace>/models/_downloaded/ (download-history ledgers)
// Legacy flat layout (still recognized):
//   <workspace>/stl_files/<id>_<Model Name>/…

const path = require("node:path");
const fs = require("node:fs");

const WINDOWS_RESERVED = new Set([
    "CON", "PRN", "AUX", "NUL",
    "COM1", "COM2", "COM3", "COM4", "COM5", "COM6", "COM7", "COM8", "COM9",
    "LPT1", "LPT2", "LPT3", "LPT4", "LPT5", "LPT6", "LPT7", "LPT8", "LPT9"
]);

function isWindowsReservedName(name) {
    const stem = name.split(".")[0].toUpperCase();
    return WINDOWS_RESERVED.has(stem);
}

// Sanitize ONE path component for display while keeping it readable.
// Mirrors sanitize_display_folder_name in mmf-layout.sh.
function sanitizeDisplayFolderName(name) {
    let cleaned = String(name ?? "");
    // Control characters become a space; DEL is removed.
    // eslint-disable-next-line no-control-regex
    cleaned = cleaned.replace(/[\u0000-\u001f\u007f]/g, (ch) => (ch === "\t" || ch === "\n" || ch === "\r" ? " " : ""));
    // Windows-invalid characters (backslash handled with the same set here).
    cleaned = cleaned.replace(/[<>:"/\\|?*]/g, "");
    while (cleaned.includes("  ")) cleaned = cleaned.split("  ").join(" ");
    cleaned = cleaned.trim();
    while (/[. ]$/.test(cleaned)) cleaned = cleaned.slice(0, -1);
    if (!cleaned) return "unnamed";
    if (isWindowsReservedName(cleaned)) cleaned = `${cleaned}_`;
    if (cleaned.length > 96) {
        cleaned = cleaned.slice(0, 96);
        while (/[. ]$/.test(cleaned)) cleaned = cleaned.slice(0, -1);
        if (!cleaned) cleaned = "unnamed";
    }
    return cleaned;
}

// Workspace-level well-known directories. The configured workspace IS the
// archive root: creator folders live directly under it, whatever the
// workspace folder happens to be named.
function modelsPath(workspace) {
    return workspace;
}
function metadataPath(workspace) {
    return path.join(workspace, "_metadata");
}
function historyDirPath(workspace) {
    return path.join(workspace, "_downloaded");
}

// True when a directory is a model directory of the given id: it contains the
// compact model_<id>.json (written at directory-claim time by Step 2).
function dirBelongsToModel(dir, modelId) {
    return fs.existsSync(path.join(dir, `model_${modelId}.json`));
}

// Case-insensitive sibling lookup inside one parent (Windows-safe).
function findCiSibling(parent, want) {
    let entries = [];
    try {
        entries = fs.readdirSync(parent, { withFileTypes: true });
    } catch (_error) {
        return "";
    }
    const lower = want.toLowerCase();
    const hit = entries.find((entry) => entry.name.toLowerCase() === lower);
    return hit ? hit.name : "";
}

// Creator name from a model's OWN metadata — never from GUI state.
// Mirrors layout_creator_from_metadata in mmf-layout.sh.
function creatorFromMetadata(json) {
    const creator = json?.creator;
    const candidates = [
        typeof creator === "object" && creator ? creator.name : "",
        typeof creator === "object" && creator ? creator.username : "",
        json?.profile?.name,
        json?.profile?.username,
        json?.author,
        typeof creator === "string" ? creator : ""
    ];
    const name = candidates.map((value) => String(value ?? "").trim()).find((value) => value.length > 0) || "";
    if (!name) return "Unknown Creator";
    const cleaned = sanitizeDisplayFolderName(name);
    return cleaned || "Unknown Creator";
}

// Resolves (and creates) the destination model directory for one model:
// models/<Creator>/<Model>[_<id>]/. Mirrors layout_resolve_model_dir,
// including the immediate model_<id>.json identity stamp.
function resolveModelDir(modelsRoot, modelId, json) {
    const creatorDir = creatorFromMetadata(json);
    let modelName = sanitizeDisplayFolderName(String(json?.name ?? "").trim());
    if (!modelName || modelName === "unnamed") modelName = "unnamed_model";

    const creatorPath = path.join(modelsRoot, creatorDir);
    fs.mkdirSync(creatorPath, { recursive: true });

    const claim = (dir) => {
        fs.mkdirSync(dir, { recursive: true });
        const stamp = path.join(dir, `model_${modelId}.json`);
        if (!fs.existsSync(stamp)) {
            fs.writeFileSync(stamp, JSON.stringify(json ?? {}, null, 2));
        }
        return dir;
    };

    const modelDir = path.join(creatorPath, modelName);
    if (fs.existsSync(modelDir)) {
        if (dirBelongsToModel(modelDir, modelId) || !hasAnyModelStamp(modelDir)) {
            return claim(modelDir);
        }
        return claim(path.join(creatorPath, `${modelName}_${modelId}`));
    }
    const existing = findCiSibling(creatorPath, modelName);
    if (existing) {
        const existingDir = path.join(creatorPath, existing);
        if (dirBelongsToModel(existingDir, modelId) || !hasAnyModelStamp(existingDir)) {
            return claim(existingDir);
        }
        return claim(path.join(creatorPath, `${modelName}_${modelId}`));
    }
    return claim(modelDir);
}

function hasAnyModelStamp(dir) {
    try {
        return fs.readdirSync(dir).some((name) => /^model_\d+\.json$/.test(name));
    } catch (_error) {
        return false;
    }
}

// Recognized model ids on disk, scanning ALL layouts under one workspace:
//   archive root: <ws>/<Creator>/<Model>/ with a model_<id>.json stamp and an
//                 archive under STL/ (or at the model dir root, legacy-mixed)
//   legacy flat:  <ws>/stl_files/<id>_<name>/ containing any .zip
//   alpha.28:     <ws>/models/<Creator>/<Model>/ (pre-repair tree)
function scanModelIdsOnDisk(workspace) {
    const ids = new Set();
    let incomplete = 0;
    const stlRoot = path.join(workspace, "stl_files");

    const scanCreatorTree = (root, skipSelf) => {
        try {
            for (const creator of fs.readdirSync(root, { withFileTypes: true })) {
                if (!creator.isDirectory()) continue;
                if (creator.name.startsWith("_") || creator.name.startsWith(".")) continue;
                if (skipSelf.has(creator.name)) continue;
                const creatorDir = path.join(root, creator.name);
                let modelDirs = [];
                try {
                    modelDirs = fs.readdirSync(creatorDir, { withFileTypes: true });
                } catch (_error) {
                    continue;
                }
                for (const model of modelDirs) {
                    if (!model.isDirectory()) continue;
                    const modelDir = path.join(creatorDir, model.name);
                    const stamp = /^model_(\d+)\.json$/.exec(
                        (fs.readdirSync(modelDir).find((f) => /^model_\d+\.json$/.test(f)) || "")
                    );
                    if (!stamp) continue;
                    try {
                        const stlDir = path.join(modelDir, "STL");
                        const hasArchive = [
                            ...(fs.existsSync(stlDir) ? fs.readdirSync(stlDir) : []),
                            ...fs.readdirSync(modelDir).filter((f) => f.toLowerCase().endsWith(".zip"))
                        ].some((f) => f.toLowerCase().endsWith(".zip"));
                        if (hasArchive) ids.add(parseInt(stamp[1], 10));
                        else incomplete += 1;
                    } catch (_error) {
                        incomplete += 1;
                    }
                }
            }
        } catch (_error) {
            // no tree at this level
        }
    };

    try {
        for (const entry of fs.readdirSync(stlRoot, { withFileTypes: true })) {
            if (!entry.isDirectory()) continue;
            const dir = path.join(stlRoot, entry.name);
            const m = /^(\d+)_/.exec(entry.name);
            if (!m) continue;
            try {
                const hasArchive = fs.readdirSync(dir).some((f) => f.toLowerCase().endsWith(".zip"));
                if (hasArchive) ids.add(parseInt(m[1], 10));
                else incomplete += 1;
            } catch (_error) {
                incomplete += 1;
            }
        }
    } catch (_error) {
        // no legacy tree
    }

    // The archive root itself (creator folders live directly under the
    // workspace) plus the alpha.28 pre-repair tree one level down.
    scanCreatorTree(workspace, new Set(["stl_files", "models"]));
    scanCreatorTree(path.join(workspace, "models"), new Set());

    return { ids: [...ids].sort((a, b) => a - b), incomplete };
}

module.exports = {
    modelsPath,
    metadataPath,
    historyDirPath,
    sanitizeDisplayFolderName,
    creatorFromMetadata,
    resolveModelDir,
    scanModelIdsOnDisk,
    isWindowsReservedName
};
