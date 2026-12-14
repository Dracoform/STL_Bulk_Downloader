const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { createFolderGrants } = require("../electron/folder-grants");

function workspace(t) {
    const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "stl-directory-fixture-")));
    t.after(() => fs.rmSync(base, { recursive: true, force: true }));
    const root = fs.mkdirSync(path.join(base, "library with spaces"), { recursive: true });
    const outside = fs.mkdirSync(path.join(base, "library with spaces sibling"), { recursive: true });
    return { base, root, outside, grants: createFolderGrants() };
}

test("only native-selected roots and their physical descendants become eligible", (t) => {
    const { grants, root, outside } = workspace(t);
    assert.equal(grants.allow(root), null);
    assert.equal(grants.grant(root), root);
    assert.equal(grants.requirePath(root).path, root);
    assert.equal(grants.allow(outside), null);
    assert.equal(grants.allow(root + path.sep + ".." + path.sep + path.basename(outside)), null);
    const child = path.join(root, "future", "batch");
    assert.equal(grants.requirePath(child, { missing: true }).exists, false);
    assert.equal(fs.existsSync(child), false);
});

test("rejects links or junctions, hardlinks and a grant root replaced after selection", (t) => {
    const { grants, root, outside } = workspace(t);
    grants.grant(root);
    const link = path.join(root, "external-link");
    fs.symlinkSync(outside, link, process.platform === "win32" ? "junction" : "dir");
    assert.equal(grants.allow(link), null);
    assert.equal(grants.allow(path.join(link, "child"), { missing: true }), null);
    assert.throws(() => grants.inspectTree(root), /plain file/);
    fs.rmSync(link, { recursive: true, force: true });
    const source = path.join(outside, "file");
    fs.writeFileSync(source, "outside fixture");
    const hardlink = path.join(root, "hardlink");
    fs.linkSync(source, hardlink);
    assert.equal(grants.allow(hardlink, { kind: "file" }), null);
    fs.renameSync(root, root + "-moved");
    fs.mkdirSync(root);
    assert.equal(grants.allow(root), null);
});

test("only bounded, regular files can be read, and files cannot be opened as directories", (t) => {
    const { grants, root, outside } = workspace(t);
    grants.grant(root);
    const input = path.join(root, "model_42.json");
    fs.writeFileSync(input, "{}");
    assert.equal(grants.allow(input), null);
    assert.equal(grants.readText(input, 2), "{}");
    assert.throws(() => grants.readText(input, 1), /read limit/);
    assert.throws(() => grants.readText(path.join(outside, "unused"), 2));
});

test("IPC dispatch performs grants before workflow writes and asks for native install consent", () => {
    const main = fs.readFileSync(path.resolve(__dirname, "../electron/main.js"), "utf8");
    assert.doesNotMatch(main, /Relaunch as Administrator|relaunchCurrentAppAsAdmin|getAllowedOpenPathRoots/);
    assert.match(main, /const permissionCheck = await ensureWorkflowPermissions[\s\S]*?const plan = buildStepPlan/);
    assert.match(main, /"desktop:install-missing-dependencies"[\s\S]*?dialog\.showMessageBox[\s\S]*?if \(response !== 1\)[\s\S]*?return installMissingDependencies/);
});
