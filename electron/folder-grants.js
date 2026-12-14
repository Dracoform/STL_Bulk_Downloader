const fs = require("node:fs");
const path = require("node:path");

function absolutePath(value) {
    if (typeof value !== "string" || !path.isAbsolute(value) || /[\x00-\x1f\x7f]/.test(value)) {
        throw new Error("Invalid workspace path.");
    }
    const root = path.parse(value).root;
    for (const component of value.slice(root.length).split(process.platform === "win32" ? /[\\/]/ : "/")) {
        if (component === "." || component === ".." ||
            (process.platform === "win32" && (component.includes(":") || /[ .]$/.test(component)))) {
            throw new Error("Invalid workspace path component.");
        }
    }
    return path.resolve(value);
}

function relativeWithin(root, target) {
    const relative = path.relative(root, target);
    return relative === ".." || relative.startsWith(".." + path.sep) || path.isAbsolute(relative) ? null : relative;
}

function readStat(target) {
    try {
        return fs.lstatSync(target);
    } catch (error) {
        if (error.code === "ENOENT") return null;
        throw error;
    }
}

function plainKind(stat, kind) {
    if (!stat || (kind === "directory" ? !stat.isDirectory() : !stat.isFile() || stat.nlink !== 1)) {
        throw new Error("Workspace path is not a plain file or directory of the required type.");
    }
}

function createFolderGrants() {
    const roots = new Map();

    function grant(selected) {
        const requested = absolutePath(selected);
        plainKind(readStat(requested), "directory");
        const physical = fs.realpathSync(requested);
        if (physical === path.parse(physical).root) {
            throw new Error("Select a dedicated folder rather than a volume root.");
        }
        const { dev, ino } = fs.statSync(physical);
        roots.set(physical, { dev, ino });
        return physical;
    }

    function requirePath(value, { kind = "directory", missing = false } = {}) {
        const target = absolutePath(value);
        for (const [root, identity] of roots) {
            const relative = relativeWithin(root, target);
            if (relative === null) continue;
            const current = readStat(root);
            if (!current?.isDirectory() || current.ino !== identity.ino || current.dev !== identity.dev
                || fs.realpathSync(root) !== root) {
                continue;
            }
            if (!relative) {
                plainKind(current, kind);
                return { path: root, exists: true };
            }
            let cursor = root;
            const parts = relative.split(path.sep);
            for (const [i, part] of parts.entries()) {
                cursor = path.join(cursor, part);
                const stat = readStat(cursor);
                if (!stat && missing) return { path: target, exists: false };
                plainKind(stat, i === parts.length - 1 ? kind : "directory");
            }
            return { path: target, exists: true };
        }
        throw new Error("Select the workspace folder with the native folder picker first.");
    }

    function allow(value, options) {
        try {
            return requirePath(value, options);
        } catch (_error) {
            return null;
        }
    }

    function inspectTree(value, recursive = true) {
        const target = requirePath(value, { missing: true });
        if (!target.exists) return;
        const stack = [target.path];
        let scanned = 0;
        while (stack.length) {
            const folder = requirePath(stack.pop()).path;
            for (const entry of fs.readdirSync(folder)) {
                if (++scanned > 100000) throw new Error("Workspace safety check exceeded its entry limit.");
                const candidate = path.join(folder, entry);
                const stat = readStat(candidate);
                if (stat?.isDirectory()) {
                    if (recursive) stack.push(candidate);
                } else {
                    plainKind(stat, "file");
                }
            }
        }
    }

    function readText(value, maxBytes) {
        const target = requirePath(value, { kind: "file" }).path;
        const before = fs.lstatSync(target);
        plainKind(before, "file");
        const handle = fs.openSync(target, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
        try {
            const stat = fs.fstatSync(handle);
            plainKind(stat, "file");
            const after = fs.lstatSync(requirePath(target, { kind: "file" }).path);
            if (before.dev !== stat.dev || before.ino !== stat.ino || after.dev !== stat.dev || after.ino !== stat.ino) {
                throw new Error("Workspace file changed during open.");
            }
            if (stat.size > maxBytes) throw new Error("Workspace file exceeds the read limit.");
            const bytes = Buffer.alloc(stat.size + 1);
            let count = 0;
            while (count < bytes.length) {
                const read = fs.readSync(handle, bytes, count, bytes.length - count, null);
                if (!read) break;
                count += read;
            }
            if (count > stat.size) throw new Error("Workspace file changed during the read.");
            return bytes.subarray(0, count).toString("utf8");
        } finally {
            fs.closeSync(handle);
        }
    }

    return { grant, requirePath, allow, inspectTree, readText };
}

module.exports = { createFolderGrants };
