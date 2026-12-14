function createSessionWork() {
    let controller = new AbortController();
    const pending = new Set();

    async function run(task) {
        const work = task(controller.signal);
        pending.add(work);
        try {
            return await work;
        } finally {
            pending.delete(work);
        }
    }

    function invalidate() {
        const previous = [...pending];
        controller.abort();
        controller = new AbortController();
        return Promise.allSettled(previous);
    }

    return { run, invalidate };
}

function waitForSessionDelay(signal, milliseconds, setTimer, clearTimer) {
    signal.throwIfAborted();
    return new Promise((resolve, reject) => {
        const cancel = () => {
            clearTimer(timer);
            reject(signal.reason);
        };
        const timer = setTimer(() => {
            signal.removeEventListener("abort", cancel);
            resolve();
        }, milliseconds);
        signal.addEventListener("abort", cancel, { once: true });
    });
}

module.exports = { createSessionWork, waitForSessionDelay };
