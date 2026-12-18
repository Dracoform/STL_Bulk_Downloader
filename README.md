# STL Bulk Downloader

Built using deliriyum's MyMiniFactory Model Downloader  
https://gist.github.com/deliriyum/d353b9528e970e242b1915bb51da2a61

This app downloads files you own from MyMiniFactory. It is not a scraper — it uses authenticated API calls and only accesses models in your library or creations.

**Download:** https://github.com/Dracoform/STL_Bulk_Downloader/releases (v2.1.0-beta.2)

## Release scope

| Platform | Status | Distribution |
|----------|--------|--------------|
| **Windows x64** | ✅ Supported & validated | Installer published as prerelease |
| **macOS** | ⚠️ Experimental, not validated | Not distributed in this beta |
| **Docker/Linux** | 📋 Planned future development | Not available yet |

This release focuses on Windows platform validation. macOS support was previously deferred and is outside the acceptance criteria for v2.1.0-beta.2. Docker/Linux packaging is planned for future releases.

## Major improvements since the original fork

- **Update checking**: Automatically detects revised model assets on MyMiniFactory and updates only what changed — no full re-downloads
- **Creator-ZIP layout support**: Models delivered as individually preserved creator ZIPs are updated file-level (byte-for-byte, never repacked); mixed STL + ZIP collections update each asset in its own storage
- **Originals download** (macOS): Fetches individual files declared in model metadata and leaves ZIP bytes intact; includes JSON receipts with SHA-256 digests for integrity verification
- **Workflow environment**: Sandboxed MMF browsing, credential scoping, session revision enforcement, and fail-closed routing for all MyMiniFactory requests
- **Adaptive pacing**: Automatically adjusts download delays based on throttle responses — widens after 403s, narrows after clean runs

## Windows installation

1. Install the Bulk Downloader from [Releases](https://github.com/Dracoform/STL_Bulk_Downloader/releases)
2. If Windows flags an installer, stop and verify its publisher and source before running it
3. Open the application

### Step 1 — Connect your account

4. Click **Open MyMiniFactory (MMF)**
5. Log in to your MMF account and go to your profile page (leave this window open while downloading)
6. Back in the app, click **Capture session**
7. The label at the top right of Step 1 should change to "connected". If it doesn't, open **"Not connecting?"** for checks, a re-check button, and manual credential entry

### Step 2 — Choose your models

8. Pick which models to load:
   - **Everything I own** — models you have purchased or own in your Library
   - **Only models I made** — for creators who want to download their own files
   - **One creator only** — filters your Library down to a single creator ID
9. Click **Load my models**
10. If you change the selection above, click **Load my models** again
11. Use the search box to find particular models, and **"Download in batches of"** to split a large library into chunks
12. **"Set a category for every model"** is optional — it writes the same category tags into every model JSON (useful if you want to upload to another marketplace)
13. Failed models can be re-run later from **"Retry failed models, or export the list"**

### Step 3 — Download

14. Set **"Save to"** to the folder you want the files in
15. It's recommended to leave **"Test one file first, before downloading everything"** selected
16. Click **Start download**
17. If you chose a batch size, download the following batch with **Download next batch**
18. **"Run log"** shows the detailed output if you need to see what's happening

## macOS (experimental — not validated in this beta)

macOS support is **experimental and not validated** for v2.1.0-beta.2. The originals download workflow is implemented but has not passed CI validation on macOS runners. For reliable macOS usage, use the standalone [MMF Downloader](https://github.com/Dracoform/MMF_Downloader) (originals backup workflow with JSON receipts and integrity verification).

---

## Developer docs

Standalone workflow scripts require Node.js 18 or later for HTTPS requests and jq for metadata validation. The packaged desktop uses its bundled runtime. For standalone metadata and download commands, redirect standard input from a private file containing one cookie header value. Keep that file outside the repository and library and protect it with owner-only permissions (or the equivalent Windows ACL). Downloads use direct HTTPS and only follow supported MyMiniFactory routes. An unsupported destination stops the workflow with an incomplete result.

- [README-DESKTOP.md](README-DESKTOP.md) — output layout, pacing, environment variables
- [CHANGELOG.md](CHANGELOG.md) — release notes (v2.1.0-beta.2 and earlier)
- [DESKTOP_EXE.md](DESKTOP_EXE.md) — building the installer
- [_tools/MMF_DOWNLOADER_FINDINGS.md](_tools/MMF_DOWNLOADER_FINDINGS.md) — measured notes on the API, rate limiting, and archive conventions

## Legal

Use only for models you own. Respect MyMiniFactory terms of service and rate limits. This project is licensed under MIT (see [LICENSE](LICENSE)). Upstream attribution: deliriyum's MyMiniFactory Model Downloader gist; fork lineage: Zerohaus/STL_Bulk_Downloader → Dracoform/STL_Bulk_Downloader.
