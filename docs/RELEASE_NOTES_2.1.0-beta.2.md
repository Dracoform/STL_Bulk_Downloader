# Bulk Downloader 2.1.0-beta.2 (Windows x64, second public beta)

## Second public beta release — major improvements since original fork

This is the **second public beta** of STL Bulk Downloader v2.1.0, built on deliriyum's original MyMiniFactory Model Downloader gist and Zerohaus's upstream Electron wrapper. Full attribution chain documented in [NOTICE.md](../NOTICE.md).

## Release Scope

| Platform | Status | Distribution |
|----------|--------|--------------|
| **Windows x64** | ✅ Supported & validated | Installer published as prerelease |
| **macOS** | ⚠️ Experimental, not validated | Not distributed in this beta |
| **Docker/Linux** | 📋 Planned future development | Not available yet |

This release focuses on Windows platform validation. macOS support was previously deferred and is outside the acceptance criteria for v2.1.0-beta.2. Docker/Linux packaging is planned for future releases.

### Update checking for every storage layout (alpha.34 fix)

The update checker now covers **all model storage classes** without silent bypasses:

- **Individually preserved creator ZIPs**: Updated FILE-LEVEL — revised ZIP downloaded entirely, previous version snapshotted to `_versions`, only that file replaced (**never repacked, bytes preserved**)
- **Combined model archives**: Entry-level updates as before (staging copy, integrity check, snapshot, swap)
- **Mixed STL + creator ZIP collections**: Each asset updated in its own storage (STL entry inside archive, creator ZIP as separate file)
- **Legacy flat layouts**: Resolved through existing STL-first / root-second lookup

Failed updates roll back every already-applied change — previous working state stays fully intact.

### Originals download workflow (macOS experimental)

Fetches individual files declared in model metadata and leaves ZIP bytes intact:

- JSON receipts with SHA-256 digests for integrity verification
- Preserves original file structure without repacking
- Handles both STL and creator-ZIP layouts consistently

**Note**: This feature is implemented but not validated on macOS CI. Windows users can use this workflow via the standalone [MMF Downloader](https://github.com/Dracoform/MMF_Downloader).

### Workflow environment hardening

Production-grade security and reliability improvements:

- **Sandboxed MMF browsing**: All MyMiniFactory requests routed through controlled environment
- **Credential scoping**: Sessions bound to specific accounts, stale captures invalidated automatically
- **Session revision enforcement**: Request/process termination on version mismatch prevents race conditions
- **Fail-closed routing**: Unsupported destinations stop workflows with incomplete results (no silent failures)
- **Adaptive pacing**: Automatically adjusts download delays based on throttle responses — widens after 403s, narrows after clean runs

### Comprehensive test coverage

All regression suites passed locally and on Windows CI:

- 33 JavaScript + shell tests covering update checking, archive layouts, credential store, IPC boundaries, workflow environment
- Security checks (npm audit): no critical/high vulnerabilities
- Electron integration test: renderer interaction verified
- Startup smoke test: packaged app launches successfully

### Known limitations & outstanding issues

#### Platform limitations

- **Windows-only installer**: macOS users must use the standalone [MMF Downloader](https://github.com/Dracoform/MMF_Downloader) for originals backup workflow
- **Authenticated access required**: Cannot download models you don't own in your MyMiniFactory library
- **Rate limiting**: Adaptive pacing helps but does not eliminate MMF rate limits — expect occasional 403 responses during large batch downloads

#### Known CI issue (macOS experimental platform)

**Workflow**: `build-macos.yml`  
**Run ID**: `50283794247`  
**Status**: Failed on commit `5e963f6` (beta.2 release preparation)  
**Impact**: macOS artifacts not validated or distributed in this beta release

This failure is consistent with previous alpha releases (alpha.34, alpha.33). Root cause investigation is deferred to future development cycles as macOS support is experimental and outside the acceptance criteria for v2.1.0-beta.2. Windows CI passed successfully on the same commit.

## Verification status

✅ All local regression suites passed (33 JS + shell tests)  
✅ Security check clean (npm audit: no critical/high issues)  
✅ Electron integration test passed (renderer:0)  
✅ Startup smoke passed (smoke:0)  
✅ **Windows CI**: PASSED on commit `5e963f6` (run ID 50283789716)  
❌ **macOS CI**: Failed on same commit (run ID 50283794247) — experimental platform, not validated for this beta

**Release commit**: `PENDING_COMMIT_HASH`  
**Tag**: `v2.1.0-beta.2` (annotated, points to release commit)

---

*For detailed changelog and historical releases, see [CHANGELOG.md](../CHANGELOG.md).*