const assert = require("node:assert/strict");
const test = require("node:test");
const { normalizeNativePath } = require("../electron/native-path");

test("doubled backslashes from escaped examples collapse to native separators", () => {
    assert.equal(normalizeNativePath("C:\\\\Models"), "C:\\Models");
    assert.equal(normalizeNativePath("C:\\\\Users\\\\YourName\\\\models"), "C:\\Users\\YourName\\models");
});

test("forward slashes are normalized on Windows drive paths", () => {
    assert.equal(normalizeNativePath("C:/Models/sub"), "C:\\Models\\sub");
    assert.equal(normalizeNativePath("C:\\Models//mixed\\/path"), "C:\\Models\\mixed\\path");
});

test("UNC paths keep their leading double separator", () => {
    assert.equal(normalizeNativePath("\\\\NAS\\models", { platform: "win32" }), "\\\\NAS\\models");
    assert.equal(normalizeNativePath("\\\\\\\\NAS\\\\models", { platform: "win32" }), "\\\\NAS\\models");
    assert.equal(normalizeNativePath("//NAS/models", { platform: "win32" }), "\\\\NAS\\models");
    assert.equal(normalizeNativePath("\\\\NAS\\models", { platform: "win32" }), "\\\\NAS\\models");
});

test("extended-length paths keep their prefix verbatim", () => {
    assert.equal(normalizeNativePath("\\\\?\\C:\\very\\long\\path"), "\\\\?\\C:\\very\\long\\path");
    assert.equal(normalizeNativePath("\\\\?\\C:\\\\very\\\\path"), "\\\\?\\C:\\very\\path");
    assert.equal(normalizeNativePath("\\\\?\\UNC\\server\\share"), "\\\\?\\UNC\\server\\share");
});

test("wrapping quotes from pasted JSON or shell values are stripped", () => {
    assert.equal(normalizeNativePath('"C:\\Models"'), "C:\\Models");
    assert.equal(normalizeNativePath("'C:\\Models'"), "C:\\Models");
});

test("posix paths collapse duplicate separators but keep the leading one", () => {
    assert.equal(normalizeNativePath("/home/user//models", { platform: "linux" }), "/home/user/models");
    assert.equal(normalizeNativePath("//share//x", { platform: "linux" }), "//share/x");
    assert.equal(normalizeNativePath("home/user", { platform: "linux" }), "home/user");
});

test("empty and whitespace input stays empty", () => {
    assert.equal(normalizeNativePath(""), "");
    assert.equal(normalizeNativePath("   "), "");
    assert.equal(normalizeNativePath(null), "");
});
