// Native path normalization for user-entered workspace paths.
//
// Users type or paste download folders; the value must never require
// JavaScript/JSON/shell escaping knowledge. Doubled separators (e.g. from
// escaped examples or pasted JSON like "C:\\Models") collapse to single
// separators, forward slashes are accepted on Windows, and special Windows
// prefixes (UNC \\server\share, extended-length \\?\C:\..., \\?\UNC\server\...)
// are preserved verbatim.
function normalizeNativePath(value, options = {}) {
    const platform = options.platform
        || (typeof process !== "undefined" && process.platform)
        || "linux";
    const isWindows = platform === "win32";
    let input = typeof value === "string" ? value.trim() : "";
    if (!input) {
        return "";
    }

    // Strip symmetric wrapping quotes (pasted from JSON, .properties or shell).
    input = input.replace(/^["']+/, "").replace(/["']+$/, "").trim();
    if (!input) {
        return "";
    }

    const drivePath = /^[A-Za-z]:[\\/]/.test(input);
    const uncPath = isWindows
        ? (/^\\\\/.test(input) || /^\/\/[^/]/.test(input))
        : /^\\\\/.test(input);
    const extendedPrefix = /^\\\\\?\\(?:UNC\\)?/.exec(input);

    if (!drivePath && !uncPath) {
        // POSIX paths: collapse duplicate separators except a leading one.
        return input.replace(/(?<=[^\/])\/{2,}/g, "/");
    }

    if (extendedPrefix) {
        // Extended-length paths only accept backslashes and must keep the
        // prefix exactly as written.
        const rest = input.slice(extendedPrefix[0].length).replace(/[\\/]+/g, "\\");
        return extendedPrefix[0] + rest;
    }

    const leadingPrefix = uncPath ? "\\\\" : "";
    const rest = input.slice(leadingPrefix.length).replace(/[\\/]+/g, "\\").replace(/^\\+/, "");
    return leadingPrefix + rest;
}

module.exports = { normalizeNativePath };
