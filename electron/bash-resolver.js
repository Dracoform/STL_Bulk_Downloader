const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { buildWorkflowEnvironment } = require("./workflow-environment");

const isWindows = process.platform === "win32";
const isMac = process.platform === "darwin";

/**
 * Shell/tool resolution shared by the desktop app and the test suites.
 *
 * checkBash() resolves the Bash executable exactly the way the application
 * does: `where`/`which` first, with the Microsoft Store WindowsApps bash
 * stub rejected on Windows, then the known Git Bash install locations
 * (Program Files, per-user installs, and derived from the `git` on PATH).
 * The resolved binary is verified with `--version` before use.
 */
function runCommand(executable, args, timeoutMs = 20000, configured = {}) {
    try {
        const result = spawnSync(executable, args, {
            encoding: "utf8",
            env: buildWorkflowEnvironment("probe", process.env, configured, process.platform),
            windowsHide: true,
            timeout: timeoutMs
        });

        const stdout = (result.stdout || "").trim();
        const stderr = (result.stderr || "").trim();

        return {
            ok: result.status === 0,
            status: result.status,
            stdout,
            stderr,
            error: result.error ? String(result.error.message || result.error) : ""
        };
    } catch (error) {
        return {
            ok: false,
            status: -1,
            stdout: "",
            stderr: "",
            error: String(error.message || error)
        };
    }
}

function firstLine(text) {
    if (!text) {
        return "";
    }

    return text.split(/\r?\n/)[0].trim();
}

function isExecutableFile(filePath) {
    if (!filePath || !fs.existsSync(filePath)) {
        return false;
    }

    try {
        const stat = fs.statSync(filePath);
        if (!stat.isFile()) {
            return false;
        }

        if (isWindows) {
            return /\.(exe|cmd|bat|com)$/i.test(filePath);
        }

        fs.accessSync(filePath, fs.constants.X_OK);
        return true;
    } catch (_error) {
        return false;
    }
}

function findUnixCommandFallback(command) {
    if (isWindows || !command) {
        return "";
    }

    const commonRoots = isMac
        ? ["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin", "/usr/sbin", "/sbin"]
        : ["/usr/local/sbin", "/usr/local/bin", "/usr/sbin", "/usr/bin", "/sbin", "/bin"];

    for (const root of commonRoots) {
        const candidate = path.join(root, command);
        if (isExecutableFile(candidate)) {
            return candidate;
        }
    }

    return "";
}

function whereCommand(command) {
    if (!isWindows) {
        const result = runCommand("which", [command]);
        const resolved = result.ok ? firstLine(result.stdout) : "";
        if (resolved) {
            return resolved;
        }

        return findUnixCommandFallback(command);
    }

    const result = runCommand("where.exe", [command]);
    return result.ok ? firstLine(result.stdout) : "";
}

function isWindowsAppsBashPath(commandPath) {
    if (!commandPath) {
        return false;
    }

    return commandPath.toLowerCase().includes("\\microsoft\\windowsapps\\bash.exe");
}

function findGitBashPath() {
    const commonPaths = [
        "C:\\Program Files\\Git\\bin\\bash.exe",
        "C:\\Program Files\\Git\\usr\\bin\\bash.exe",
        "C:\\Program Files (x86)\\Git\\bin\\bash.exe",
        "C:\\Program Files (x86)\\Git\\usr\\bin\\bash.exe"
    ];

    if (process.env.LOCALAPPDATA) {
        commonPaths.push(path.join(process.env.LOCALAPPDATA, "Programs", "Git", "bin", "bash.exe"));
        commonPaths.push(path.join(process.env.LOCALAPPDATA, "Programs", "Git", "usr", "bin", "bash.exe"));
    }

    const gitPath = whereCommand("git");
    if (gitPath) {
        const gitRoot = path.resolve(path.dirname(gitPath), "..");
        commonPaths.push(path.join(gitRoot, "bin", "bash.exe"));
        commonPaths.push(path.join(gitRoot, "usr", "bin", "bash.exe"));
    }

    for (const candidate of commonPaths) {
        if (fs.existsSync(candidate)) {
            return candidate;
        }
    }

    return "";
}

function checkBash() {
    const commandPath = whereCommand("bash");
    const gitBashPath = findGitBashPath();

    const fallbackPath = isWindows
        ? (gitBashPath || (isWindowsAppsBashPath(commandPath) ? "" : commandPath))
        : (commandPath || gitBashPath);

    if (!fallbackPath) {
        return {
            installed: false,
            version: "",
            path: ""
        };
    }

    const versionResult = runCommand(fallbackPath, ["--version"]);

    return {
        installed: versionResult.ok,
        version: firstLine(versionResult.stdout),
        path: fallbackPath
    };
}

module.exports = {
    runCommand,
    firstLine,
    isExecutableFile,
    findUnixCommandFallback,
    whereCommand,
    isWindowsAppsBashPath,
    findGitBashPath,
    checkBash
};
