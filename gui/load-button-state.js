// Loading-state lifecycle for the creator "Load Models" button, shared
// between the sandboxed renderer UI and the regression tests. DOM-free by
// design. Exposed as window.MmfLoadButtonState in the renderer (no
// nodeIntegration — CommonJS require is unavailable there) and via
// module.exports for the Node test suites, following the existing
// gui/creator-selection.js exposure pattern.
//
// Guarantees:
//  - While a retrieval runs: "Loading..." and disabled.
//  - On EVERY exit path (success, failure, cancellation, empty result,
//    stale response): the enabled state is restored and the label reflects
//    the CURRENT selection ("Load Creator Models" / "Load All Models").
//  - Only the most recent retrieval owns the button: a stale run's cleanup
//    never clobbers a newer run's loading state, and a stale response is
//    never applied after a creator switch.
(function () {
    "use strict";

    const LABEL_ALL = "Load All Models";
    const LABEL_CREATOR = "Load Creator Models";
    const LABEL_LOADING = "Loading...";

    class LoadButtonController {
        // button: { disabled, textContent } (a DOM button or a test double)
        // getSelectedCreatorId: () => string|null, read at label-restore time
        // so the restored label always reflects the CURRENT selection.
        constructor(button, getSelectedCreatorId) {
            this.button = button || null;
            this.getSelectedCreatorId = getSelectedCreatorId || (() => null);
            this.runSequence = 0;
        }

        labelForCurrentSelection() {
            return this.getSelectedCreatorId() ? LABEL_CREATOR : LABEL_ALL;
        }

        begin() {
            const token = ++this.runSequence;
            if (this.button) {
                this.button.disabled = true;
                this.button.textContent = LABEL_LOADING;
            }

            return token;
        }

        ownsUi(token) {
            return token === this.runSequence;
        }

        // A response may only be applied when no newer retrieval started AND
        // the creator selection has not changed since the request was made.
        resultsUsable(token, creatorIdAtStart) {
            return this.ownsUi(token)
                && (this.getSelectedCreatorId() ?? null) === (creatorIdAtStart ?? null);
        }

        // Idempotent cleanup for one run: safe to call from a finally block.
        finish(token) {
            if (!this.ownsUi(token) || !this.button) {
                return; // a newer retrieval owns the controls
            }

            this.button.disabled = false;
            this.button.textContent = this.labelForCurrentSelection();
        }

        // Restores the scope label unless a retrieval is visibly running.
        refreshLabel() {
            if (!this.button || this.button.disabled || this.button.textContent === LABEL_LOADING) {
                return;
            }

            this.button.textContent = this.labelForCurrentSelection();
        }
    }

    const api = {
        LABEL_ALL,
        LABEL_CREATOR,
        LABEL_LOADING,
        LoadButtonController
    };

    if (typeof module !== "undefined" && module.exports) {
        module.exports = api;
    }
    if (typeof window !== "undefined") {
        window.MmfLoadButtonState = api;
    }
})();
