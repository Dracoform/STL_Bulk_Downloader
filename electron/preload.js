const { contextBridge, ipcRenderer } = require("electron");

// Sandboxed preloads may only require a fixed Electron allowlist — local
// modules are unavailable, so all helper logic (e.g. native path
// normalization) lives in the main process and is reached over IPC.

contextBridge.exposeInMainWorld("desktopApi", {
    checkDependencies: () => ipcRenderer.invoke("desktop:check-dependencies"),
    installMissingDependencies: () => ipcRenderer.invoke("desktop:install-missing-dependencies"),
    getRuntimeInfo: (payload) => ipcRenderer.invoke("desktop:get-runtime-info", payload),
    nextBatchFolder: (payload) => ipcRenderer.invoke("desktop:next-batch-folder", payload),
    scanDownloadedIds: (payload) => ipcRenderer.invoke("desktop:scan-downloaded-ids", payload),
    recordDownloadedIds: (payload) => ipcRenderer.invoke("desktop:record-downloaded-ids", payload),
    migrateArchiveLayout: (payload) => ipcRenderer.invoke("desktop:migrate-archive-layout", payload),
    pickDirectory: (payload) => ipcRenderer.invoke("desktop:pick-directory", payload),
    openPath: (payload) => ipcRenderer.invoke("desktop:open-path", payload),
    listModelJsonFiles: (payload) => ipcRenderer.invoke("desktop:list-model-json-files", payload),
    readModelJsonFile: (payload) => ipcRenderer.invoke("desktop:read-model-json-file", payload),
    getCategoryTaxonomy: () => ipcRenderer.invoke("desktop:get-category-taxonomy"),
    loadSettings: () => ipcRenderer.invoke("desktop:load-settings"),
    saveSettings: (payload) => ipcRenderer.invoke("desktop:save-settings", payload),
    importSession: (payload) => ipcRenderer.invoke("desktop:import-session", payload),
    changeCredentialStorage: (action) => ipcRenderer.invoke("desktop:change-credential-storage", action),
    resolveOwnModelIds: (payload) => ipcRenderer.invoke("desktop:resolve-own-model-ids", payload),
    clearCatalogCache: () => ipcRenderer.invoke("desktop:clear-catalog-cache"),
    browseCreators: (payload) => ipcRenderer.invoke("desktop:browse-creators", payload),
    showConfirmDialog: (payload) => ipcRenderer.invoke("desktop:show-confirm-dialog", payload),
    showAlertDialog: (payload) => ipcRenderer.invoke("desktop:show-alert-dialog", payload),
    openMmfLogin: () => ipcRenderer.invoke("desktop:open-mmf-login"),
    captureMmfSession: () => ipcRenderer.invoke("desktop:capture-mmf-session"),
    checkWorkspace: (payload) => ipcRenderer.invoke("desktop:check-workspace", payload),
    normalizeNativePath: (value) => ipcRenderer.invoke("desktop:normalize-native-path", { value }),
    validateMmfSession: (payload) => ipcRenderer.invoke("desktop:validate-mmf-session", payload),
    closeMmfLogin: () => ipcRenderer.invoke("desktop:close-mmf-login"),
    clearMmfBrowserSession: () => ipcRenderer.invoke("desktop:clear-mmf-browser-session"),
    startWorkflowStep: (payload) => ipcRenderer.invoke("desktop:start-workflow-step", payload),
    stopWorkflowStep: () => ipcRenderer.invoke("desktop:stop-workflow-step"),
    onWorkflowLog: (handler) => {
        const listener = (_event, payload) => handler(payload);
        ipcRenderer.on("workflow:log", listener);
        return () => ipcRenderer.removeListener("workflow:log", listener);
    },
    onWorkflowState: (handler) => {
        const listener = (_event, payload) => handler(payload);
        ipcRenderer.on("workflow:state", listener);
        return () => ipcRenderer.removeListener("workflow:state", listener);
    },
    onCatalogProgress: (handler) => {
        const listener = (_event, payload) => handler(payload);
        ipcRenderer.on("catalog:progress", listener);
        return () => ipcRenderer.removeListener("catalog:progress", listener);
    }
});
