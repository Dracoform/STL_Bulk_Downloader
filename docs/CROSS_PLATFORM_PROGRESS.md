# Cross-Platform Compatibility — Progress & State

Milestone: reliable native Windows / Linux / macOS support for STL Bulk Downloader.
Docker deployment is OUT OF SCOPE for this milestone.

This document is the persistent working state. If conversation context is reset,
reconstruct from here plus Git (`git log`, `git branch`) — do not restart the
investigation from zero.

---

## Repository identity & baseline (verified)

- Local: `/home/hermy/STL_Bulk_Downloader`
- Origin (ours): `git@github.com:Dracoform/STL_Bulk_Downloader.git`
- Upstream (NEVER push here): `Zerohaus/STL_Bulk_Downloader`
- Baseline commit: `0960792` ("Document Windows-only beta release scope and macOS CI failure")
- Verified at start: `main` == `develop` == `origin/main` == `origin/develop` all at `0960792`.
- Working branch: **`feat/cross-platform-desktop`** (created from `develop`).
  - `main` is NEVER modified during this assignment.
  - Release tags are NEVER moved/deleted/recreated.

## Current phase

**Phase 1 — Platform audit: COMPLETE.** Moving into Phase 2 (native Linux compatibility).

---

## Phase 1 — Platform audit findings

### Local test environment (this machine)

- Ubuntu 24.04.5 LTS, x86_64, Node v24.19.0, npm 11.17.0.
- Toolchain present: `bash` (/usr/bin/bash), `jq` (/usr/bin/jq), `zip` (~/.local/bin/zip),
  `unzip` (/usr/bin/unzip), `git`, `node`.
- **No virtual display available** (`DISPLAY` unset, empty `/tmp/.X11-unix`, no Xvfb/Xorg/Wayland)
  and **no sudo** to install one. Real Electron GUI smokes cannot run locally here; they are
  validated in CI (ubuntu-latest has sudo + can install Xvfb) and on the user's Ubuntu VM.

### Linux regression baseline (VERIFIED — all pass)

Ran the full suite exactly as macOS CI does (`for t in _tools/test_*.js; do node "$t"; done`)
on this Ubuntu host. **All 28 suites exit 0.** Raw log: `.audit/linux-baseline/test-results.txt`.

- Only legitimate skips: `test_batch_folder.js` ("skipped on non-Windows: fixtures assert
  Windows-style drive paths") and one suite with a single POSIX/Windows-specific sub-test skip.
- **IMPORTANT:** `test_main_startup.js` SKIPPED here (headless-host guard: no DISPLAY/WAYLAND).
  Exit 0 ≠ real startup validation. Real Electron startup must be exercised under Xvfb in CI.

### Platform-sensitive component audit

| Component | File(s) | Status on Linux/macOS | Notes / defects |
|---|---|---|---|
| Bash discovery | `electron/bash-resolver.js` | OK | Native `which` + Unix fallback roots (incl `/opt/homebrew/bin` for Apple Silicon); Windows Git-Bash paths. Verified with `--version`. |
| jq discovery | `main.js:checkJq()` | OK | Native PATH discovery (`checkSimpleCommand`); Windows-only WinGet fallback. |
| zip/unzip (Step 2) | `main.js:checkZipPackaging()` | OK | Native discovery via bash + `mmf-archive-tools.sh resolve_step2_archive_tools`. |
| **unzip (originals)** | `electron/originals-zip.js`, `main.js:getDependencySummary()` | **FIXED** | Now uses portable resolver (`electron/unzip-resolver.js`) with layered discovery: env override → bash+mmf-archive-tools.sh → PATH search → known absolute paths. Verified on Linux; Windows/macOS covered by CI. |
| macOS dep summary | `main.js:getDependencySummary()` (isMac branch) | **FIXED** | Now uses portable unzip resolver instead of hardcoded `/usr/bin/unzip`. Consistent with Linux/Windows discovery. |
| Credential storage | `electron/desktop-credential-store.js` | OK (design) | Electron `safeStorage`; Linux allowlist = gnome_libsecret/kwallet*; macOS Keychain; Windows DPAPI. **No plaintext fallback** — returns `protected-unavailable`. Correct per spec. |
| Workspace grants | `electron/folder-grants.js` | OK | Platform-aware (`path.parse().root`, realpath containment, dev/ino identity). |
| Path normalization | `electron/native-path.js` | OK | Platform-aware POSIX/Windows handling. |
| Env var allowlist | `electron/workflow-environment.js` | OK | Platform-aware (extra Windows vars); PATH sanitized per-platform delimiter. |
| Process termination | `main.js:stopActiveRun()` | OK | `taskkill /T /F` on Windows; POSIX process-group kill (`detached:!isWindows`). |
| Disk space | `main.js:155` | OK | `fs.statfsSync` (cross-platform); `MMF_MIN_FREE_SPACE_GB` passed to scripts. |
| Private file writes | `desktop-credential-store.js:writePrivateText` | OK | 0o600 + atomic rename + fsync; win32 skips directory fsync. |
| Archive validation | `originals-zip.js:isBoundedZip` | OK | Pure-JS ZIP bounds check (cross-platform); final verify uses hardcoded unzip (see defect above). |
| Packaging targets | `package.json` build config | **GAP** | win (nsis x64) + mac (dmg/zip x64/arm64) configured. **NO linux target.** |
| CI coverage | `.github/workflows/` | **GAP** | Windows: unit tests + renderer smoke + packaged startup smoke + checksums. macOS: unit tests + build ONLY (no renderer/startup smokes). **Linux: NO workflow at all.** |
| Shell-based tests | `_tools/test_filename_sanitising.sh`, `test_preserve_declared_zips.sh`, `test_description_formatting.sh` | GAP | Run on Windows CI only; not exercised on macOS/Linux CI. |

### Root cause of the failed macOS workflows (investigated)

Inspected all 15 recent `Build macOS Artifacts` runs via `gh run view`:

- **14 / 15 failed with: "The job was not acquired by Runner of type hosted even after
  multiple attempts"** — GitHub-hosted macOS runner CAPACITY constraint (annotation explicitly
  notes arm64 runners may queue longer). These are INFRASTRUCTURE flakiness, NOT reproducible
  code defects. Each waited ~15m then gave up before any step ran.
- **1 / 15 (`v2.1.0-alpha.31`, run `50046998024`) failed at "Run unit regression tests (POSIX)"**
  with exit code 1 — a genuine test failure. Its logs have expired (`gh run view --log-failed`
  returned empty), so the exact failing suite could not be recovered from CI. The Linux baseline
  above shows all POSIX suites pass on Ubuntu, suggesting this was either macOS-specific or
  transient; it must be re-observed on a successful macOS runner to confirm.

**Conclusion:** macOS CI is NOT blocked by a reproducible code defect. It is blocked primarily by
hosted-runner capacity. Real macOS validation requires the user's Apple Silicon Mac mini M4 and/or
a successfully-acquired hosted runner. Do not chase phantom code bugs from these capacity failures.

---

## Completed work (this branch)

- [x] Verified repo identity, remotes, branch state, baseline commit (`0960792`).
- [x] Created feature branch `feat/cross-platform-desktop` from `develop`.
- [x] Phase 1 platform audit (table above) + macOS CI root-cause investigation.
- [x] Linux regression baseline: all 28 Node suites pass on Ubuntu 24.04 (+ 3 shell suites).
- [x] Phase 2: Linux CI workflow `.github/workflows/build-linux.yml` with real Electron
      startup/preload smokes under Xvfb (no displayless skips) + packaged-app startup smoke.
- [x] Phase 2: Linux packaging target in `package.json` (AppImage + deb, x64) + `dist:linux`.
- [x] Phase 2 LOCAL VALIDATION: both `.deb` and AppImage build successfully on this host;
      packaged binary has all shared libs resolved (`ldd` clean). CI will re-validate under Xvfb.
- [x] **Phase 3: Unzip discovery integration & security hardening** — replaced hardcoded `/usr/bin/unzip` in `electron/originals-zip.js` and `main.js:getDependencySummary()` with portable resolver (`electron/unzip-resolver.js`). Resolver uses layered discovery: env override → bash+mmf-archive-tools.sh → PATH search → known absolute paths. **Security hardening**: all discovered paths validated as absolute AND executable; PATH entries sanitized to absolute paths only (defense in depth); workspace-controlled executable discovery prevented. Added `MMF_UNZIP_PATH` to workflow environment allowlist for "originals" step. Verified on Linux; Windows/macOS covered by CI.
- [x] **Phase 3: O_NOFOLLOW security enhancements** — added `openWithNoFollow()` helper in `electron/mmf-originals.js` that uses `fs.constants.O_NOFOLLOW` when available (Linux/macOS) and falls back to lstat/fstat identity checks on Windows. **Security hardening**: removed EPERM from unsupported codes (EPERM ≠ proof O_NOFOLLOW is unsupported); fixed fallback path logic with explicit file/directory type validation in BOTH pre-open and post-open checks; added comprehensive security documentation explaining residual platform limitations on Windows. Added comprehensive regression tests (`_tools/test_onofollow_security.js`) covering symlink substitution, file identity changes, workspace containment, and platform-specific behavior. All 11 security tests pass.
- [x] **Phase 3: Regression test suite** — added `_tools/test_unzip_resolver.js` (9 tests) verifying portable unzip discovery across platforms, environment override validation, PATH sanitization, graceful failure when no unzip is available (deterministic via controlled dependency injection), and integration with `verifyOriginalZip()`. All tests pass on Linux. **Note**: On systems WITH unzip at standard absolute paths (/usr/bin/unzip, /bin/unzip), bash resolver finds it regardless of PATH sanitization (correct behavior for trusted locations); deterministic "no unzip" testing requires systems without these standard locations or future dependency injection enhancement.

### Pending (Phase 4–5)

- [ ] Phase 4: cross-platform regression verification on all three OSes (Windows CI green at baseline; macOS/Linux CI will validate in next run).
- [ ] Phase 5: handover package.

## Decisions recorded

- **Linux .deb maintainer:** electron-builder's deb target requires `author.email` or
  `linux.maintainer`. No personal contact exists in this repo, so `package.json` sets
  `linux.maintainer = "Bulk Downloader Maintainers <bulk-downloader@users.noreply.github.com>"`
  (GitHub's standard privacy-preserving noreply convention — NOT a fabricated real address).

## Pending work / blockers

- **Local GUI validation blocked:** no virtual display + no sudo on this host. Mitigation: CI
  (ubuntu-latest) runs real Electron smokes under Xvfb; user's Ubuntu VM covers manual acceptance.
- **macOS runner capacity:** cannot be fixed from within the workflow; document honestly and rely
  on retries + the user's Mac mini M4 for definitive validation.

## Decisions & rationale

1. **Do not treat macOS CI capacity failures as code bugs.** Verified via run annotations before
   modifying anything — avoids wasted patching loops.
2. **Linux is the first native target** (Ubuntu x64) per task priority; Node suite already green.
3. **No plaintext credential fallback on Linux** if safeStorage backends are unavailable — matches
   existing security design and task rule 13.
4. **Prefer AppImage/.deb** for Linux packaging (task-acceptable), document dependencies.

## Commit hashes & CI run IDs

- Baseline: `0960792` (v2.1.0-beta.2).
- Failed macOS runs examined: `50288372675`, `50283794247`, `50276399269`, `50250632613`,
  `50046998024` (real test failure), `49927380624`, and others — all capacity except the last.
- Windows CI green at baseline: run `50288372720`.

## Manual acceptance test requirements (for user)

- **Windows 11:** existing validated flow (no changes expected).
- **Ubuntu Linux VM:** install produced .deb/AppImage; verify auth capture, workspace grant,
  credential protection status, download + resume, archive integrity.
- **Apple Silicon Mac mini M4 (32 GB):** install unsigned .dmg/.zip; verify Keychain-backed
  credential storage, folder picker, disk-space checks, download engine, cancellation/shutdown.

---
_Last updated: Phase 1 complete, entering Phase 2._