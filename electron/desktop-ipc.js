function createDesktopIpcRegistrar(ipcMain, getWindow, pageUrl) {
    return (channel, handler) => {
        ipcMain.handle(channel, (event, ...args) => {
            const window = getWindow();
            if (!window || window.isDestroyed()) {
                throw new Error("Untrusted desktop IPC sender.");
            }

            const contents = window.webContents;
            const sender = event.senderFrame;
            if (contents.isDestroyed() || event.sender !== contents || !sender) {
                throw new Error("Untrusted desktop IPC sender.");
            }

            const main = contents.mainFrame;
            if (!main || sender.processId !== main.processId || sender.routingId !== main.routingId
                || sender.url !== pageUrl || main.url !== pageUrl) {
                throw new Error("Untrusted desktop IPC sender.");
            }
            return handler(event, ...args);
        });
    };
}

function protectDesktopNavigation(webContents) {
    const deny = (event) => event.preventDefault();
    webContents.on("will-navigate", deny);
    webContents.on("will-frame-navigate", deny);
    webContents.on("will-redirect", deny);
    webContents.setWindowOpenHandler(() => ({ action: "deny" }));
}

module.exports = { createDesktopIpcRegistrar, protectDesktopNavigation };
