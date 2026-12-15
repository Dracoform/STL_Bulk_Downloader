const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { createWorkspaceGrantPersistence } = require("../electron/workspace-grants-persist");

function fixture(t) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "workspace-persist-"));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const store = path.join(dir, "workspace-grants.json");
    const granted = [];
    const folderGrants = {
        grant: (p) => { granted.push(p); return p; },
        inspectTree: () => {}
    };
    return { dir, store, folderGrants, granted, persistence: createWorkspaceGrantPersistence({ filePath: store, folderGrants }) };
}

test("a granted workspace is persisted and re-granted after a restart simulation", (t) => {
    const { dir, store, folderGrants, granted, persistence } = fixture(t);
    const workspace = path.join(dir, "models");
    fs.mkdirSync(workspace);

    assert.equal(persistence.persistGrant(workspace), true);
    assert.ok(fs.existsSync(store));

    // Restart: a fresh persistence instance over the same store must restore.
    const restored = createWorkspaceGrantPersistence({ filePath: store, folderGrants }).restoreGrants();
    assert.deepEqual(restored, [workspace]);
    assert.deepEqual(granted, [workspace]);
});

test("a renamed, deleted or tampered workspace is not restored", (t) => {
    const { dir, store, folderGrants, granted, persistence } = fixture(t);
    const workspace = path.join(dir, "models");
    fs.mkdirSync(workspace);
    persistence.persistGrant(workspace);

    // Rename changes the canonical path: not restored (and the pruned entry
    // is removed from the store).
    const moved = path.join(dir, "models-renamed");
    fs.renameSync(workspace, moved);
    assert.deepEqual(createWorkspaceGrantPersistence({ filePath: store, folderGrants }).restoreGrants(), []);
    assert.deepEqual(granted, []);
    assert.equal(JSON.parse(fs.readFileSync(store, "utf8")).workspaces.length, 0);

    // Re-persist, then tamper with the recorded identity: still not restored.
    fs.mkdirSync(workspace);
    persistence.persistGrant(workspace);
    const raw = JSON.parse(fs.readFileSync(store, "utf8"));
    raw.workspaces[0].ino = raw.workspaces[0].ino + 1;
    fs.writeFileSync(store, JSON.stringify(raw));
    assert.deepEqual(createWorkspaceGrantPersistence({ filePath: store, folderGrants }).restoreGrants(), []);
    assert.deepEqual(granted, []);
    assert.equal(fs.existsSync(moved), true);
});

test("a deleted workspace entry is pruned and a writable-but-new folder needs the picker", (t) => {
    const { dir, store, folderGrants, granted, persistence } = fixture(t);
    const workspace = path.join(dir, "models");
    fs.mkdirSync(workspace);
    persistence.persistGrant(workspace);

    fs.rmSync(workspace, { recursive: true, force: true });
    assert.deepEqual(createWorkspaceGrantPersistence({ filePath: store, folderGrants }).restoreGrants(), []);
    assert.deepEqual(granted, []);

    // Recreating a folder at the same path yields a fresh identity: still not
    // restored automatically; the picker is required.
    fs.mkdirSync(workspace);
    assert.deepEqual(createWorkspaceGrantPersistence({ filePath: store, folderGrants }).restoreGrants(), []);
});

test("the store never contains secrets and bounds the number of workspaces", (t) => {
    const { dir, store, persistence } = fixture(t);
    for (let i = 0; i < 8; i++) {
        const workspace = path.join(dir, `ws-${i}`);
        fs.mkdirSync(workspace);
        persistence.persistGrant(workspace);
    }
    const raw = JSON.parse(fs.readFileSync(store, "utf8"));
    assert.ok(raw.workspaces.length <= 5);
    for (const entry of raw.workspaces) {
        assert.deepEqual(Object.keys(entry).sort(), ["dev", "grantedAt", "ino", "path"]);
    }
    assert.doesNotMatch(fs.readFileSync(store, "utf8"), /cookie|secret|jwt|token/i);
});
