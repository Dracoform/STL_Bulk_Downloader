const assert = require("node:assert/strict");
const test = require("node:test");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

// Regression suite for the pure metadata comparison engine
// (mmf_update_plan.sh) behind "Check existing models for updates":
// unchanged, added, revised (size / created_at), renamed, removed assets,
// filename-fallback matching for id-less items, advisory-size null rules
// and hard failure modes. The engine feeds the pipeline's selective
// download, so every classification here maps directly onto a transfer or
// a preserved file.

const BASH = process.platform === "win32" ? "bash" : "/bin/bash";
const TEST_PATH = process.platform === "win32"
    ? process.env.PATH
    : "/home/hermy/.local/bin:/usr/bin:/bin";
const REPO = path.resolve(__dirname, "..");
const SCRIPT = path.join(REPO, "mmf_update_plan.sh");

function bash(args) {
    return spawnSync(BASH, args, {
        env: { ...process.env, PATH: TEST_PATH },
        encoding: "utf8",
        cwd: REPO,
        maxBuffer: 16 * 1024 * 1024
    });
}

const jqReady = bash(["-c", "command -v jq"]).status === 0;

function runPlan(t, archived, fresh) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mmf-update-plan-"));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const archPath = path.join(dir, "archived.json");
    const freshPath = path.join(dir, "fresh.json");
    if (archived !== null) fs.writeFileSync(archPath, JSON.stringify(archived));
    if (fresh !== null) fs.writeFileSync(freshPath, JSON.stringify(fresh));
    return bash([SCRIPT, archPath, freshPath]);
}

const item = (over = {}) => ({
    id: 1, filename: "a.stl",
    created_at: "2024-01-01T00:00:00Z",
    size: 100, download_url: "https://www.myminifactory.com/download/1?downloadfile=a.stl",
    ...over
});
const meta = (...items) => ({ files: { items } });

function actionOf(plan, filename) {
    return plan.assets.find((a) => a.filename === filename);
}

test("all-unchanged metadata produces an empty plan with no transfers", (t) => {
    if (!jqReady) t.skip("requires native jq");
    const run = runPlan(t, meta(item()), meta(item()));
    assert.equal(run.status, 0, run.stderr);
    const plan = JSON.parse(run.stdout);
    assert.equal(plan.status, "unchanged");
    assert.deepEqual(plan.counts, { new: 0, revised: 0, removed: 0, renamed: 0 });
    assert.equal(plan.assets.length, 1);
    assert.equal(plan.assets[0].action, "keep");
    assert.equal(plan.assets[0].download_url, item().download_url, "download_url preserved verbatim");
});

test("a new asset id is classified as add/new", (t) => {
    if (!jqReady) t.skip("requires native jq");
    const run = runPlan(t, meta(item()), meta(item(), item({ id: 2, filename: "b.stl", size: 200, download_url: "https://www.myminifactory.com/download/2?downloadfile=b.stl" })));
    assert.equal(run.status, 0, run.stderr);
    const plan = JSON.parse(run.stdout);
    assert.equal(plan.status, "updates");
    assert.equal(plan.counts.new, 1);
    const b = actionOf(plan, "b.stl");
    assert.equal(b.action, "add");
    assert.equal(b.reason, "new");
    assert.equal(b.old_filename, null);
    assert.equal(b.download_url.includes("download/2"), true, "fresh download URL is carried to the plan");
});

test("declared size change alone marks the asset revised", (t) => {
    if (!jqReady) t.skip("requires native jq");
    const run = runPlan(t, meta(item()), meta(item({ size: 250 })));
    const plan = JSON.parse(run.stdout);
    assert.equal(plan.counts.revised, 1);
    assert.equal(plan.assets[0].action, "replace");
    assert.equal(plan.assets[0].reason, "revised");
});

test("created_at change alone marks the asset revised", (t) => {
    if (!jqReady) t.skip("requires native jq");
    const run = runPlan(t, meta(item()), meta(item({ created_at: "2024-02-02T10:11:12Z" })));
    const plan = JSON.parse(run.stdout);
    assert.equal(plan.counts.revised, 1);
    assert.equal(plan.assets[0].action, "replace");
});

test("size and created_at both changed count as ONE revised asset", (t) => {
    if (!jqReady) t.skip("requires native jq");
    const run = runPlan(t, meta(item()), meta(item({ size: 999, created_at: "2025-05-05T05:05:05Z" })));
    const plan = JSON.parse(run.stdout);
    assert.equal(plan.counts.revised, 1);
    assert.equal(plan.counts.new, 0);
    assert.equal(plan.assets.length, 1);
});

test("renamed asset counts as renamed, not revised, and carries old_filename", (t) => {
    if (!jqReady) t.skip("requires native jq");
    const run = runPlan(t, meta(item()), meta(item({ filename: "a2.stl" })));
    const plan = JSON.parse(run.stdout);
    assert.equal(plan.counts.renamed, 1);
    assert.equal(plan.counts.revised, 0);
    const a2 = actionOf(plan, "a2.stl");
    assert.equal(a2.action, "rename");
    assert.equal(a2.old_filename, "a.stl");
});

test("an asset gone from the fresh metadata is removed but preserved (status unchanged)", (t) => {
    if (!jqReady) t.skip("requires native jq");
    const run = runPlan(t, meta(item(), item({ id: 2, filename: "b.stl", size: 200 })), meta(item()));
    const plan = JSON.parse(run.stdout);
    assert.equal(plan.status, "unchanged", "a removal alone downloads nothing");
    assert.equal(plan.counts.removed, 1);
    assert.deepEqual(plan.removed, [{ id: "2", filename: "b.stl" }]);
});

test("renamed + added + removed are counted independently", (t) => {
    if (!jqReady) t.skip("requires native jq");
    const run = runPlan(t,
        meta(item(), item({ id: 2, filename: "b.stl", size: 200 }), item({ id: 3, filename: "gone.stl", size: 300 })),
        meta(item({ filename: "a-renamed.stl" }), item({ id: 2, filename: "b.stl", size: 200 }), item({ id: 4, filename: "new.stl", size: 400 })));
    const plan = JSON.parse(run.stdout);
    assert.equal(plan.status, "updates");
    assert.equal(plan.counts.renamed, 1);
    assert.equal(plan.counts.new, 1);
    assert.equal(plan.counts.removed, 1);
    assert.equal(plan.counts.revised, 0);
});

test("id-less assets fall back to filename matching", (t) => {
    if (!jqReady) t.skip("requires native jq");
    const run = runPlan(t,
        meta(item({ id: null })),
        meta(item({ id: null, created_at: "2026-01-01T00:00:00Z" })));
    const plan = JSON.parse(run.stdout);
    assert.equal(plan.counts.revised, 1, "same filename, changed upload time -> revised");
    assert.equal(plan.assets[0].action, "replace");
    assert.equal(plan.assets[0].old_filename, "a.stl");

    const run2 = runPlan(t,
        meta(item({ id: null })),
        meta(item({ id: null, filename: "other.stl" })));
    const plan2 = JSON.parse(run2.stdout);
    assert.equal(plan2.counts.new, 1, "different filename with no id -> add");
});

test("null sizes on both sides are equal; one null is a revision", (t) => {
    if (!jqReady) t.skip("requires native jq");
    const equal = JSON.parse(runPlan(t, meta(item({ size: null })), meta(item({ size: null }))).stdout);
    assert.equal(equal.status, "unchanged");

    const revised = JSON.parse(runPlan(t, meta(item({ size: null })), meta(item({ size: 100 }))).stdout);
    assert.equal(revised.counts.revised, 1);
});

test("malformed fresh JSON exits 2 with an empty stdout", (t) => {
    if (!jqReady) t.skip("requires native jq");
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mmf-update-plan-bad-"));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const archPath = path.join(dir, "arch.json");
    const freshPath = path.join(dir, "fresh.json");
    fs.writeFileSync(archPath, JSON.stringify(meta(item())));
    fs.writeFileSync(freshPath, "{not json");
    const run = bash([SCRIPT, archPath, freshPath]);
    assert.equal(run.status, 2, `expected exit 2, got ${run.status}`);
    assert.match(run.stderr, /^mmf_update_plan:/);
    assert.equal(run.stdout, "", "no partial plan may be printed on failure");
});

test("a missing archived file exits 2 with a diagnostic", (t) => {
    if (!jqReady) t.skip("requires native jq");
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mmf-update-plan-miss-"));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const freshPath = path.join(dir, "fresh.json");
    fs.writeFileSync(freshPath, JSON.stringify(meta(item())));
    const run = bash([SCRIPT, path.join(dir, "missing.json"), freshPath]);
    assert.equal(run.status, 2);
    assert.match(run.stderr, /^mmf_update_plan:/);
    assert.equal(run.stdout, "");
});
