// Creator-selection reset logic, shared between the renderer UI and the
// regression tests. DOM-free by design: the pure functions here describe
// WHAT a creator switch clears and WHAT it must preserve; gui/app.js wires
// them to the actual fields.
//
// Context from the alpha.23 live test: after downloading one creator's
// models, the Clear button only emptied the model list — the creator filter,
// the search field and the finished batch state survived, so switching
// creators appeared to require an application restart. Clearing must never
// touch the authenticated session, the authorized workspace, application
// settings, or downloaded files and history.
(function () {
    "use strict";

    // Fields whose content belongs to the creator selection and is cleared
    // on a switch.
    const CLEARED_FIELDS = ["creatorIdFilter", "modelSearchQuery", "modelIdsText"];

    // Everything a creator switch must preserve. Listed explicitly so the
    // regression tests can assert non-goals, not just goals.
    const PRESERVED = [
        "authenticatedSession",
        "authorizedWorkspace",
        "applicationSettings",
        "diskReserve",
        "archiveMode",
        "downloadedFiles",
        "downloadHistoryLedger"
    ];

    // True while a download is active or paused: a creator switch must stop
    // the current batch safely first (renderer confirms and waits for the
    // pipeline to end before applying the reset).
    function creatorSwitchBlocked(state) {
        const source = state || {};
        return Boolean(source.activeRunId) || Boolean(source.pipelineRunning) || Boolean(
            source.batchProgress && source.batchProgress.inProgress
        );
    }

    // Pure description of a creator-switch reset. Never mutates the input.
    function buildCreatorSelectionReset(state) {
        const source = state || {};
        // The previous batch outcome (completed/partial/stopped/failed) is
        // deliberately not carried over: the new selection starts idle.

        return {
            blocked: creatorSwitchBlocked(source),
            clearedFields: CLEARED_FIELDS.slice(),
            fields: {
                creatorIdFilter: "",
                modelSearchQuery: "",
                modelIdsText: ""
            },
            batchProgress: {
                completedIds: [],
                inProgressIds: [],
                inProgress: false,
                // A finished or stopped batch belongs to the previous
                // creator's selection; the new selection starts idle.
                lastStatus: "idle",
                lastError: ""
            },
            preserved: PRESERVED.slice(),
            // The finished batch's outcome is historical fact and survives in
            // the ledger and on disk; only the live selection state resets.
            keepsCompletedHistory: true
        };
    }

    // Case-insensitive partial-name search over the creator index. Preserves
    // the index's alphabetical order; an empty query returns everything.
    function filterCreatorsByQuery(creators, query) {
        const needle = String(query || "").trim().toLowerCase();
        const source = Array.isArray(creators) ? creators : [];
        if (!needle) return source.slice();
        return source.filter((creator) => {
            if (!creator) return false;
            const name = String(creator.name || "").toLowerCase();
            const username = String(creator.username || "").toLowerCase();
            const id = String(creator.creatorId || "");
            return name.includes(needle) || username.includes(needle) || id.includes(needle);
        });
    }

    // Resolve a creator entry by ID (used to restore a persisted selection
    // against the loaded index).
    function findCreatorById(creators, creatorId) {
        const wanted = String(creatorId || "").trim();
        const source = Array.isArray(creators) ? creators : [];
        return source.find((creator) => creator && String(creator.creatorId) === wanted) || null;
    }

    const api = {
        CLEARED_FIELDS,
        PRESERVED,
        creatorSwitchBlocked,
        buildCreatorSelectionReset,
        filterCreatorsByQuery,
        findCreatorById
    };

    if (typeof module !== "undefined" && module.exports) {
        module.exports = api;
    }
    if (typeof window !== "undefined") {
        window.MmfCreatorSelection = api;
    }
})();
