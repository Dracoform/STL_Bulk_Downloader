#!/bin/bash

# Legacy Step 2 entrypoint.
# Keeps backward compatibility while delegating to the hardened implementation.

script_source="${BASH_SOURCE[0]}"
[[ "$script_source" == */* ]] || script_source="./$script_source"
exec "$BASH" "${script_source%/*}/mmf_download_stl_files_enhanced.sh" "$@"
