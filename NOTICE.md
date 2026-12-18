# NOTICE — Attribution and Licensing

This project is a fork of [Zerohaus/STL_Bulk_Downloader](https://github.com/Zerohaus/STL_Bulk_Downloader), which itself was based on deliriyum's original MyMiniFactory Model Downloader gist.

## Attribution Chain

### 1. Original Source: deliriyum
- **Project**: MyMiniFactory Model Downloader (gist)
- **URL**: https://gist.github.com/deliriyum/d353b9528e970e242b1915bb51da2a61
- **License**: Public gist (no explicit license file found; treated as public domain for redistribution purposes)
- **Contribution**: Original workflow scripts for downloading MyMiniFactory models via authenticated API calls

### 2. Upstream Fork: Zerohaus
- **Project**: STL Bulk Downloader
- **URL**: https://github.com/Zerohaus/STL_Bulk_Downloader
- **License**: MIT License (see LICENSE file)
- **Contribution**: Electron desktop application wrapper, Windows installer build system, initial UI improvements

### 3. Upstream Contributor: ODominguez777
- **Contribution**: Input focus fix (PR #1), significant code contributions to the upstream project
- **Copyright Holder**: Named in LICENSE file as `Copyright (c) 2026 ODominguez777`
- **Note**: Repository ownership does not equate to copyright ownership. The existing MIT LICENSE is preserved verbatim without modification.

### 4. Current Fork: Dracoform
- **Project**: STL Bulk Downloader (this repository)
- **URL**: https://github.com/Dracoform/STL_Bulk_Downloader
- **License**: MIT License (preserved from upstream, see LICENSE file)
- **Contribution**: v2.1.0 enhancements including:
  - Update checking for revised model assets
  - Creator-ZIP layout support with byte-for-byte preservation
  - Originals download workflow (macOS) with JSON receipts and SHA-256 integrity verification
  - Workflow environment hardening (sandboxed browsing, credential scoping, session revision enforcement)
  - Adaptive pacing based on throttle responses

## Third-Party Components

### Info-ZIP (Windows zip/unzip tools)
- **Version**: Info-ZIP 3.0 (zip.exe), Info-ZIP 5.51 (unzip.exe) — GnuWin32 builds
- **License**: Copyright (c) 1990-2008 Info-ZIP. See [Info-ZIP license](https://infozip.sourceforge.net/license.html).
- **Location**: `tools/` directory
- **Purpose**: Windows-compatible zip/unzip utilities for Step 2 packaging and integrity testing

## Licensing Summary

This project is distributed under the MIT License (see LICENSE file), which preserves the original copyright attribution to ODominguez777. The NOTICE.md file documents the full attribution chain from deliriyum's original gist through Zerohaus's upstream fork to Dracoform's current enhancements, ensuring proper credit is given to all contributors and source projects.

The bundled Info-ZIP tools retain their own license as documented in `tools/README.md`.

---

**Last Updated**: 2026-12-18  
**Release Version**: v2.1.0-beta.1