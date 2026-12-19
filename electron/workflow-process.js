const { setTimeout: delay } = require("node:timers/promises");

function signalGroup(pid, signal) {
    try {
        process.kill(-pid, signal);
        return true;
    } catch (error) {
        if (error.code === "ESRCH") return false;
        // Annotate which group signal the platform denied — macOS runners
        // return EPERM for cross-session killpg — so failures are
        // attributable. Callers decide how to degrade (main.js stopActiveRun
        // treats any stopProcessGroup error as "termination could not be
        // confirmed" and keeps the run tracked).
        error.message = `kill(-${pid}, ${signal}): ${error.message}`;
        throw error;
    }
}

async function stopProcessGroup(pid) {
    if (!signalGroup(pid, "SIGTERM")) return true;
    for (let attempt = 0; attempt < 30; attempt++) {
        if (!signalGroup(pid, 0)) return true;
        await delay(50);
    }
    signalGroup(pid, "SIGKILL");
    for (let attempt = 0; attempt < 40; attempt++) {
        if (!signalGroup(pid, 0)) return true;
        await delay(50);
    }
    return false;
}

async function waitForProcessClose(closed) {
    const controller = new AbortController();
    try {
        return await Promise.race([
            closed.then(() => true),
            delay(4000, false, { signal: controller.signal })
        ]);
    } finally {
        controller.abort();
    }
}

module.exports = { stopProcessGroup, waitForProcessClose };
