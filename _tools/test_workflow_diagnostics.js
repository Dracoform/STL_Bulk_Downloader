const assert = require("node:assert/strict");
const test = require("node:test");
const { createWorkflowLogFilter } = require("../electron/workflow-diagnostics");

test("workflow log buffers split secrets, headers and signed URLs before emitting", () => {
    const emitted = [];
    const filter = createWorkflowLogFilter("PHPSESSID=fixture-private-cookie; cf_clearance=fixture-private-clearance",
        (line) => emitted.push(line));
    for (const text of [
        "[MMF] Download incomplete: unapproved-destination (route=mmf-account, hop=1)\n",
        "body fixture-pri", "vate-cookie\nSet-Coo", "kie: x=other-secret\r\nAuthorization: Bearer token\n",
        "Location: ht", "tps://example.invalid/path?sig=signed-value"
    ]) {
        filter.push(Buffer.from(text));
    }
    filter.end();
    const log = emitted.join("");
    assert.match(log, /route=mmf-account, hop=1/);
    assert.match(log, /URL redacted/);
    assert.doesNotMatch(log, /fixture-private|other-secret|Bearer token|signed-value|example\.invalid/);
});

test("oversized or interrupted diagnostics cannot emit a sensitive suffix", () => {
    const emitted = [];
    const filter = createWorkflowLogFilter("", (line) => emitted.push(line));
    filter.push(Buffer.from("https://example.invalid/?sig=" + "a".repeat(68000)));
    filter.push(Buffer.from("sensitive-tail"));
    filter.end();
    assert.deepEqual(emitted, ["[oversized diagnostic omitted]\n"]);
});

test("ordinary typed progress survives intact", () => {
    const emitted = [];
    const filter = createWorkflowLogFilter("", (line) => emitted.push(line));
    filter.push(Buffer.from('MMF_PROGRESS {"modelId":"123","status":"failed"}\n'));
    filter.end();
    assert.deepEqual(emitted, ['MMF_PROGRESS {"modelId":"123","status":"failed"}\n']);
});
