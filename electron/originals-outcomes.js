const { RUN_REASONS } = require("./mmf-originals");

function createOriginalsOutcomes(ids, onOutcome = () => {}) {
    const expected = new Set(ids);
    const received = new Map();
    let valid = true;

    function receive(line) {
        const prefix = "MMF_RESULT ";
        if (!line.startsWith(prefix)) return false;
        try {
            const row = JSON.parse(line.slice(prefix.length));
            if (!expected.has(row?.modelId) || received.has(row.modelId) || !["published", "reused", "incomplete"].includes(row.status)
                || (row.status === "incomplete" && !RUN_REASONS.has(row.reason))) {
                valid = false;
            } else {
                const { modelId, status } = row;
                const outcome = status === "incomplete" ? { modelId, status, reason: row.reason } : { modelId, status };
                received.set(modelId, outcome);
                onOutcome(outcome, received.size, expected.size);
            }
        } catch (_error) {
            valid = false;
        }
        return true;
    }

    function finish(code) {
        const outcomes = valid ? [...received.values()] : [];
        const completedIds = outcomes.filter((entry) => entry.status !== "incomplete").map((entry) => entry.modelId);
        return { outcomes, completedIds, success: code === 0 && valid && completedIds.length === expected.size };
    }

    return { receive, finish };
}

module.exports = { createOriginalsOutcomes };
