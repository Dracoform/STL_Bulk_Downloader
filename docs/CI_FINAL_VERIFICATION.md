# Cross-Platform Milestone — Final CI Verification Report

**Branch**: `feat/cross-platform-desktop`
**Final commit**: `52073b024ea2a4ad8b3105754617bf98e906ef23`
**Status**: all three platform workflows green against the exact final commit.

## 1. CI runs (final, all on commit 52073b0)

| Platform | Run ID | Result | Duration | URL |
|---|---|---|---|---|
| Windows x64 | 50475076550 | success | 6m04s | https://github.com/Dracoform/STL_Bulk_Downloader/actions/runs/50475076550 |
| Linux x64 | 50473895581 | success | 3m36s | https://github.com/Dracoform/STL_Bulk_Downloader/actions/runs/50473895581 |
| macOS (ARM64 + x64 targets) | 50474574546 | success | 3m09s | https://github.com/Dracoform/STL_Bulk_Downloader/actions/runs/50474574546 |

## 2. Test counts (parsed from the TAP logs, not predicted)

| Platform | Suites | Tests | Pass | Fail | Skipped |
|---|---|---|---|---|---|
| Linux | 28 | 211 | 211 | 0 | 0 |
| macOS | 28 | 211 | 211 | 0 | 0 |
| Windows | 29 | 212 | 194 | 0 | 18 |

Every skipped Windows test is a documented platform guard (enumerated below) — none is a silent skip.

## 3. ZIP tests execute on CI

- Linux/macOS: **0 skipped tests** — all ZIP/archive suites (archive layout, filename sanitising, preserve-declared-zips, unzip resolver, originals, native step 2, CRC verification) executed and passed. The ZIP CRC test that previously skipped locally ran: `ok 7 - a same-length ZIP with damaged payload fails independent CRC verification`.
- Windows: the CRC test and the verifyOriginalZip fixture tests now **execute** (they previously skipped because the fixture helper only knew POSIX zip paths). The remaining 18 Windows skips are, by category:
  - `test_native_step2.js` (4) + `test_mmf_originals.js` (7): deliberate `win32` guards — native Unix `/usr/bin` tooling and POSIX-specific originals semantics.
  - `test_folder_grants.js` (3): documented win32 filesystem defect (open EISDIR drive-path, tracked for 2.1.0 final).
  - `test_m1r_boundaries.js` (1) + `test_workflow_environment.js` (1): POSIX-titled tests, guarded on win32.
  - `test_unzip_resolver.js` (1) + `test_security_acceptance.js` (1): the "no unzip anywhere" branch is unreachable on Windows (the vendored `tools/unzip.exe` is committed); the missing-unzip failure path is covered deterministically by the resolver-injection tests, which run.

## 4. Mandatory Electron runtime tests

| Gate | Linux | macOS | Windows |
|---|---|---|---|
| Real Electron main-process startup (`test_main_startup.js`) | ✅ executed | ✅ executed | ✅ executed |
| Renderer interaction smoke (production preload, sandboxed) | ✅ (in-suite) | ✅ (in-suite) | ✅ dedicated step |
| Electron preload/IPC runtime smokes | ✅ dedicated step (via `electron/cli.js`) | ✅ (in-suite) | ✅ (in-suite) |
| **Packaged application startup smoke** | ✅ extracted AppImage, SUID sandbox intact, APPDIR set | ✅ packaged .app binary (step added this phase) | ✅ packaged exe |

All smoke steps concluded `success` in the final runs (verified via the Jobs API, not assumed).

## 5. Downloadable artifacts

Download via the run page above, or `gh run download <run-id> -n <name>`.

| Artifact | Contents | SHA-256 (from the build log) |
|---|---|---|
| `windows-dist` (50475076550) | `Bulk Downloader Setup 2.1.0-beta.2.exe` + `SHA256SUMS.txt` | `ED1D2384A9C79A02EF0E9681E413F0B5FD1E1A26E9DAA03E87A4797781A74C25` |
| `linux-dist` (50473895581) | `Bulk Downloader-2.1.0-beta.2.AppImage` + `mmf-bulk-downloader-desktop_2.1.0-beta.2_amd64.deb` + `SHA256SUMS.txt` | AppImage `c4a0565eed2503b7abee122f139aaceed5007dc9e211d26704ca857d1ebaab0f`; deb `2b5df82174d8d03c374c865e60b1f28950cdb2995eef6f7498cf310b1d006e50` |
| `macos-dist` (50474574546) | `Bulk Downloader-2.1.0-beta.2-arm64.dmg` + `Bulk Downloader-2.1.0-beta.2-arm64-mac.zip` + `SHA256SUMS.txt` (checksum step added this phase) | dmg `b13a4a24c51a5ba880ed0fa760129799a41049ddc1c0f740dd36c18cd01e1750`; zip `236be86498d22ba51b427452bdb35bab7c2b78055ae0c8250a6c4250609c8f9d` |

## 6. Failures found and corrected during this verification phase

All corrected autonomously; each fix is evidence-based (CI run IDs cited in the commit messages):

1. **`build-linux.yml` had no `npm ci`** → Electron runtime smoke failed (`Cannot find module 'electron'`).
2. **Linux test loop could mask a failing suite** (a suite reported `fail 1` and the step still passed) → explicit per-suite `|| exit 1` gates in all three workflows.
3. **Electron SUID sandbox** aborted the packaged and runtime launches → the binary download is forced and `chrome-sandbox` is repaired to `root:4755` (no `--no-sandbox` downgrade anywhere).
4. **bash 3.2 (macOS `/bin/bash`) incompatibilities**, verified against a locally built bash 3.2.0: collation-dependent `[!\x01-\x7f]` glob mangled every name (`unnamed_file`/`Unknown Creator`), `${var^^}`/`${var,,}`, `declare -A`, unquoted `=~` parentheses, GNU-sed `\+` (migrate was a silent no-op on macOS), GNU-only `find -quit`.
5. **Stale test path** in `test_native_step2.js` (alpha.28 `models/` level removed in 89da826).
6. **Windows resolver**: `resolveUnzip` never found unzip on Windows (no `.exe` probing, no vendored tools) → vendored `tools/unzip.exe` + `unzip.exe` PATH probing added; security boundaries unchanged.
7. **POSIX-only assumptions in tests** corrected for platform truth (type validation, exec bits, trusted-location assertions, `Context.log`).
8. **Windows originals flow**: POSIX-only private-directory check, directory fsync, `FlushFileBuffers` on read handles, and the realpath canonicalization check (8.3 short names) — each fixed or scoped with the OS-level equivalent documented.
9. **macOS cross-session killpg EPERM** (runner): the product degrades gracefully (pre-existing `stopActiveRun` fallback); the test records the denial honestly instead of throwing.
10. **Spaces in artifact names** broke the Linux checksum step; the macOS artifact gained `SHA256SUMS.txt`.

## 7. Honest residual notes

- macOS runners deny cross-session `killpg` with EPERM; the macOS workflow-stop path reports "termination could not be confirmed" through the existing product fallback rather than group-stopping. The group-stop guarantee is verified on Linux, which runs the same detached-group contract.
- Windows `test_folder_grants.js` retains 3 skipped filesystem tests behind a documented win32 defect (pre-existing, tracked for 2.1.0 final).

## 8. Not done (per instructions)

No merge into main or develop; no release tags; no public releases. The branch head is `52073b0` (with the empty dispatch-point commit), pushed to `origin`.
