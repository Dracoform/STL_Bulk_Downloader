const { posix, win32 } = require("node:path");

const commonVariables = [
    "PATH", "HOME", "LANG", "LANGUAGE", "LC_ALL", "LC_CTYPE", "LC_MESSAGES", "LC_NUMERIC",
    "LC_COLLATE", "LC_TIME", "TMPDIR", "TMP", "TEMP", "TZ"
];
const windowsVariables = [
    "SystemRoot", "WINDIR", "ComSpec", "PATHEXT", "USERPROFILE", "HOMEDRIVE", "HOMEPATH",
    "APPDATA", "LOCALAPPDATA", "ProgramData", "ProgramFiles", "ProgramFiles(x86)", "ProgramW6432"
];
const downloadVariables = ["MMF_HTTP_ELECTRON", "MMF_EMIT_PROGRESS"];
const assetVariables = [
    ...downloadVariables, "MMF_STL_FILE_DELAY_SEC", "MMF_IMAGE_DELAY_SEC", "MMF_MODEL_IDS_FILTER",
    "MMF_CATEGORY_SELECTION_JSON", "MMF_CATEGORY_SELECTION_TAG_NAMES_JSON", "MMF_NAMING_FORMAT",
    "MMF_MAX_NAME_LENGTH",
    // Disk reserve and Archive Mode shape the asset pipeline's failure
    // behaviour; the update check decides whether archived models are
    // re-verified. All three are consumed by mmf_download_stl_files_enhanced.sh.
    "MMF_MIN_FREE_SPACE_GB", "MMF_ARCHIVE_MODE", "MMF_CHECK_UPDATES"
];
const stepVariables = new Map([
    ["originals", ["ELECTRON_RUN_AS_NODE", "MMF_UNZIP_PATH"]],
    // Step 1 consumes the update-check refresh flag: with update checking on,
    // existing valid metadata is refreshed into .fresh side files instead of
    // being skipped outright.
    ["step1", [...downloadVariables, "MMF_METADATA_DELAY_SEC", "MMF_DOWNLOAD_ROOT", "MMF_MODEL_IDS_PATH", "MMF_METADATA_REFRESH"]],
    ["step2-test", assetVariables],
    ["step2-full", assetVariables],
    ["step3", ["MMF_BASE_PATH", "MMF_EXTRACT_IN_PLACE"]],
    ["step4", ["MMF_JSON_PATH", "MMF_FOLDERS_PATH", "MMF_NAMING_FORMAT", "MMF_MAX_NAME_LENGTH"]]
]);

function buildWorkflowEnvironment(step, ambient, configured = {}, platform = process.platform) {
    const isWindows = platform === "win32";
    const platformVariables = isWindows ? [...commonVariables, ...windowsVariables] : commonVariables;
    const canonicalNames = new Map(platformVariables.map((name) => [isWindows ? name.toUpperCase() : name, name]));
    const environment = {};
    for (const [name, value] of Object.entries(ambient)) {
        const canonical = canonicalNames.get(isWindows ? name.toUpperCase() : name);
        if (canonical && typeof value === "string" && !Object.hasOwn(environment, canonical)) {
            environment[canonical] = value;
        }
    }

    for (const name of ["PATH", ...(stepVariables.get(step) || [])]) {
        if (Object.hasOwn(configured, name) && typeof configured[name] === "string") {
            environment[name] = configured[name];
        }
    }
    if (environment.PATH !== undefined) {
        const { delimiter, isAbsolute } = isWindows ? win32 : posix;
        environment.PATH = environment.PATH.split(delimiter).filter((entry) =>
            isAbsolute(entry) && (!isWindows || /^[A-Za-z]:[\/\\]/.test(entry.trim()))
        ).join(delimiter);
    }
    return environment;
}

function writeWorkflowCredential(stdin, cookie) {
    // The launcher handles process failure separately. EPIPE can occur if a
    // worker exits before reading, so the stream error must not crash Electron.
    stdin.on("error", () => {});
    stdin.end(cookie ? `${cookie}\n` : undefined);
}

module.exports = { buildWorkflowEnvironment, writeWorkflowCredential };
