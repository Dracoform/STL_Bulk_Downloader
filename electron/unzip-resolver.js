// Portable unzip executable discovery for cross-platform originals verification.
// Reuses the existing bash-based resolution (mmf-archive-tools.sh resolve_step2_archive_tools)
// as primary, with portable fallbacks for environments where bash is unavailable or
// the archive tools script cannot be located.
//
// SECURITY: This resolver uses TRUSTED system locations only:
//   - MMF_UNZIP_PATH env override (set by main.js, passes through workflow environment allowlist)
//   - Bash + mmf-archive-tools.sh (uses absolute paths to trusted executables)
//   - PATH search (sanitized to absolute paths only via workflow-environment.js)
//   - Known fallback roots (/usr/bin/unzip, /opt/homebrew/bin/unzip, etc.)
// Workspace-controlled executable discovery is NOT permitted. The resolver validates that
// all discovered paths are absolute and executable before returning them.

const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");

// Known unzip locations across supported platforms (fallback order).
const KNOWN_UNZIP_ROOTS = [
    "/usr/bin/unzip",           // Standard Linux/Unix
    "/bin/unzip",               // Alternative Unix location
    "/opt/homebrew/bin/unzip",  // macOS Apple Silicon Homebrew
    "/usr/local/bin/unzip",     // macOS Intel Homebrew / custom installs
];

// Binary names to probe in PATH directories and in the vendored tool
// directory: on Windows the executable carries the .exe extension, and the
// application vendors Info-ZIP into tools/ (scripts/fetch-windows-zip.js).
const UNZIP_BINARY_NAMES = process.platform === "win32"
    ? ["unzip.exe", "unzip"]
    : ["unzip"];

const VENDORED_TOOL_CANDIDATES = process.platform === "win32"
    ? ["tools/unzip.exe", "unzip.exe"]
    : [];

/**
 * Validate that a path is absolute and executable.
 * Returns the validated path or null if invalid.
 */
function validateExecutablePath(candidate) {
    if (typeof candidate !== "string" || !path.isAbsolute(candidate)) return null;
    try {
        fs.accessSync(candidate, fs.constants.X_OK);
        return candidate;
    } catch (_error) {
        return null;
    }
}

/**
 * Attempt to resolve unzip via bash + mmf-archive-tools.sh (same mechanism as
 * main.js checkZipPackaging). Returns the resolved path or null if unavailable.
 */
function resolveViaBash(scriptRoot) {
    const bashCandidates = ["/usr/bin/bash", "/bin/bash"];
    let bashPath = null;
    for (const candidate of bashCandidates) {
        try {
            fs.accessSync(candidate, fs.constants.X_OK);
            bashPath = candidate;
            break;
        } catch (_error) { /* not found */ }
    }
    if (!bashPath) return null;

    const archiveTools = path.join(scriptRoot, "mmf-archive-tools.sh");
    if (!fs.existsSync(archiveTools)) return null;

    try {
        // resolve_step2_archive_tools outputs: zip_path\nunzip_path
        const stdout = execFileSync(bashPath, [
            "-c",
            'source "$1" || exit 1; SCRIPT_DIR="${1%/*}"; resolve_step2_archive_tools',
            "archive-preflight", archiveTools
        ], { encoding: "utf8", timeout: 10000, stdio: ["ignore", "pipe", "ignore"] });

        const lines = stdout.trim().split(/\r?\n/);
        if (lines.length >= 2 && lines[1]) {
            const unzipPath = validateExecutablePath(lines[1].trim());
            if (unzipPath) return unzipPath;
        }
    } catch (_error) { /* bash resolution failed */ }

    return null;
}

/**
 * Search PATH for unzip using a portable approach (no shell dependency).
 * Validates that all PATH entries are absolute paths before searching.
 * On Windows each directory is probed for unzip.exe as well as unzip.
 */
function resolveViaPath() {
    const pathDirs = (process.env.PATH || "").split(path.delimiter)
        .filter(Boolean)
        .map(dir => dir.trim())
        .filter(dir => path.isAbsolute(dir)); // Defense in depth: only absolute paths
    
    for (const dir of pathDirs) {
        for (const name of UNZIP_BINARY_NAMES) {
            const candidate = path.join(dir, name);
            const validated = validateExecutablePath(candidate);
            if (validated) return validated;
        }
    }
    return null;
}

/**
 * Prefer the application-vendored Info-ZIP tools when present (Windows
 * packaging ships tools/unzip.exe next to the app). These are part of the
 * trusted application payload — never workspace-controlled.
 */
function resolveViaVendoredTools(scriptRoot) {
    if (!scriptRoot) return null;
    for (const candidate of VENDORED_TOOL_CANDIDATES) {
        const validated = validateExecutablePath(path.join(scriptRoot, candidate));
        if (validated) return validated;
    }
    return null;
}

/**
 * Try known fallback roots (macOS Homebrew, custom installs).
 */
function resolveViaKnownRoots() {
    for (const candidate of KNOWN_UNZIP_ROOTS) {
        const validated = validateExecutablePath(candidate);
        if (validated) return validated;
    }
    return null;
}

/**
 * Resolve the unzip executable path using layered discovery:
 * 1. Environment override (MMF_UNZIP_PATH) — set by main.js when spawning workers
 * 2. Bash + mmf-archive-tools.sh (existing project mechanism)
 * 3. Portable PATH search (sanitized to absolute paths only)
 * 4. Known fallback roots (/opt/homebrew/bin, /usr/local/bin, etc.)
 *
 * All discovered paths are validated as absolute and executable before returning.
 * Workspace-controlled executable discovery is NOT permitted.
 *
 * @param {string} [scriptRoot] - Repository root for locating mmf-archive-tools.sh
 * @param {Function} [resolverOverride] - Optional custom resolver for testing (returns path or null)
 * @returns {string|null} Resolved unzip path or null if not found
 */
function resolveUnzip(scriptRoot, resolverOverride = null) {
    // Allow dependency injection for deterministic failure-path testing.
    if (typeof resolverOverride === "function") {
        const result = resolverOverride();
        return validateExecutablePath(result);
    }

    // 1. Environment override (highest priority — set by parent process, passes through allowlist)
    const envOverride = validateExecutablePath(process.env.MMF_UNZIP_PATH);
    if (envOverride) return envOverride;

    // 2. Bash-based resolution (reuses existing project mechanism with absolute paths)
    if (scriptRoot) {
        const bashResult = resolveViaBash(scriptRoot);
        if (bashResult) return bashResult;
    }

    // 3. Vendored application tools (Windows packaging: tools/unzip.exe)
    const vendoredResult = resolveViaVendoredTools(scriptRoot);
    if (vendoredResult) return vendoredResult;

    // 4. Portable PATH search (sanitized to absolute paths only)
    const pathResult = resolveViaPath();
    if (pathResult) return pathResult;

    // 5. Known fallback roots (/opt/homebrew/bin, /usr/local/bin, etc.)
    const knownResult = resolveViaKnownRoots();
    if (knownResult) return knownResult;

    return null;
}

module.exports = { resolveUnzip, KNOWN_UNZIP_ROOTS, validateExecutablePath };