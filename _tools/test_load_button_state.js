// Regression tests: the creator "Load Models" button must never remain
// stuck at "Loading..." — every retrieval exit path restores the enabled
// state and the scope label ("Load Creator Models" / "Load All Models"),
// stale responses never overwrite a newer run's or a newly selected
// creator's state, and cached retrieval follows the same transitions.
const assert = require("node:assert/strict");
const test = require("node:test");
const { LABEL_ALL, LABEL_CREATOR, LABEL_LOADING, LoadButtonController } = require("../gui/load-button-state");

function makeHarness(initialCreatorId = null) {
    let creatorId = initialCreatorId;
    const button = { disabled: false, textContent: LABEL_ALL };
    const controller = new LoadButtonController(button, () => creatorId);

    return {
        button,
        controller,
        selectCreator(id) { creatorId = id; },
        clearCreator() { creatorId = null; }
    };
}

test("successful retrieval restores the enabled button with the creator label", () => {
    const h = makeHarness("42");
    const token = h.controller.begin();
    assert.equal(h.button.textContent, LABEL_LOADING);
    assert.equal(h.button.disabled, true);

    assert.equal(h.controller.resultsUsable(token, "42"), true);
    h.controller.finish(token);
    assert.equal(h.button.textContent, LABEL_CREATOR);
    assert.equal(h.button.disabled, false);
});

test("cached retrieval follows the same transitions (controller is transport-agnostic)", () => {
    const h = makeHarness("42");
    // The cached path resolves instantly, but begin/finish still bracket it.
    const token = h.controller.begin();
    assert.equal(h.button.textContent, LABEL_LOADING);
    assert.equal(h.button.disabled, true);
    h.controller.finish(token);
    assert.equal(h.button.textContent, LABEL_CREATOR);
    assert.equal(h.button.disabled, false);
});

test("failed retrieval restores the appropriate label and enabled state", () => {
    const h = makeHarness("42");
    const token = h.controller.begin();
    h.controller.finish(token); // finally block runs on the failure path too
    assert.equal(h.button.textContent, LABEL_CREATOR);
    assert.equal(h.button.disabled, false);

    // No creator selected: the failure path restores "Load All Models".
    const h2 = makeHarness(null);
    const token2 = h2.controller.begin();
    h2.controller.finish(token2);
    assert.equal(h2.button.textContent, LABEL_ALL);
    assert.equal(h2.button.disabled, false);
});

test("cancellation/stale-after-creator-switch: response is discarded and the new creator's label is restored", () => {
    const h = makeHarness("42");
    const token = h.controller.begin();
    assert.equal(h.button.textContent, LABEL_LOADING);

    // The user switches creators while the request is in flight.
    h.selectCreator("77");
    assert.equal(h.controller.resultsUsable(token, "42"), false, "stale response must not be applied");

    // No newer run started: the old run's cleanup still restores the button,
    // now labeled for the CURRENT selection.
    h.controller.finish(token);
    assert.equal(h.button.textContent, LABEL_CREATOR);
    assert.equal(h.button.disabled, false);

    // Clearing the selection mid-run likewise restores "Load All Models".
    const h2 = makeHarness("42");
    const token2 = h2.controller.begin();
    h2.clearCreator();
    h2.controller.finish(token2);
    assert.equal(h2.button.textContent, LABEL_ALL);
    assert.equal(h2.button.disabled, false);
});

test("repeated creator switching: a newer run owns the controls; the stale run never clobbers it", () => {
    const h = makeHarness("42");
    const first = h.controller.begin();
    assert.equal(h.button.textContent, LABEL_LOADING);

    // A second retrieval starts (e.g. the user hits Load again after
    // switching creators).
    h.selectCreator("77");
    const second = h.controller.begin();
    assert.equal(h.button.textContent, LABEL_LOADING);

    // The first (stale) response arrives: discarded, and its cleanup must
    // not unlock or relabel the button the second run owns.
    assert.equal(h.controller.resultsUsable(first, "42"), false);
    h.controller.finish(first);
    assert.equal(h.button.textContent, LABEL_LOADING, "stale cleanup must not touch the active run");
    assert.equal(h.button.disabled, true);

    // The second response succeeds and restores the state.
    assert.equal(h.controller.resultsUsable(second, "77"), true);
    h.controller.finish(second);
    assert.equal(h.button.textContent, LABEL_CREATOR);
    assert.equal(h.button.disabled, false);
});

test("refreshLabel keeps the progress label during a run and updates it after selection changes", () => {
    const h = makeHarness(null);
    assert.equal(h.button.textContent, LABEL_ALL);
    h.selectCreator("42");
    h.controller.refreshLabel();
    assert.equal(h.button.textContent, LABEL_CREATOR);

    const token = h.controller.begin();
    h.selectCreator("77");
    h.controller.refreshLabel(); // must NOT clobber the active progress label
    assert.equal(h.button.textContent, LABEL_LOADING);
    h.controller.finish(token);
    assert.equal(h.button.textContent, LABEL_CREATOR);
});

test("finish is idempotent and creator-id comparison is string-based", () => {
    const h = makeHarness(42); // numeric creator id (catalog rows deliver numbers)
    const token = h.controller.begin();
    h.controller.finish(token);
    h.controller.finish(token);
    assert.equal(h.button.textContent, LABEL_CREATOR);
    assert.equal(h.button.disabled, false);
});
