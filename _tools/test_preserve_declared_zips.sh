#!/usr/bin/env bash
# Exercises compress_non_json_assets against the three shapes a model can take,
# using real zip files on disk rather than mocks.
set -o pipefail

SCRIPT_DIR="$(cd -- "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)" || { echo "FAIL: cannot locate repository root" >&2; exit 1; }
ROOT="$(mktemp -d)" || { echo "FAIL: mktemp -d" >&2; exit 1; }
trap 'rm -rf -- "$ROOT"' EXIT
source "$SCRIPT_DIR/mmf-archive-tools.sh" || { echo "FAIL: source mmf-archive-tools.sh" >&2; exit 1; }
resolve_step2_archive_tools >/dev/null || { echo "FAIL: resolve_step2_archive_tools (host=$(archive_system 2>&1), zip=$(resolve_bundled_zip_executable 2>&1), unzip=$(resolve_archive_tool unzip 2>&1))" >&2; exit 1; }
# Inspect archives with the same unzip executable the app resolves (bundled
# unzip.exe on Windows hosts, native unzip on POSIX) instead of assuming one
# is on PATH.
UNZIP_BIN="$(resolve_unzip_executable)"
JQ_CMD="$(command -v jq)" || { echo "FAIL: jq not on PATH" >&2; exit 1; }
PYTHON="$(command -v python3 || command -v python)" || { echo "FAIL: python not on PATH" >&2; exit 1; }
FUNCS="$ROOT/step2-functions.sh"
awk '/^TEST_MODE=false$/ { emit=1 } /^# Step 2 entry point$/ { exit } emit { print }'     "$SCRIPT_DIR/mmf_download_stl_files_enhanced.sh" > "$FUNCS" || { echo "FAIL: awk extraction of Step 2 functions" >&2; exit 1; }
source "$FUNCS" || { echo "FAIL: source extracted Step 2 functions" >&2; exit 1; }
declare -F compress_non_json_assets >/dev/null || { echo "FAIL: compress_non_json_assets not defined" >&2; exit 1; }
PRESERVE_DECLARED_ZIPS=1
MIN_FREE_SPACE_MB=0
pass=0; fail=0

check() { # name expected actual
    if [[ "$2" == "$3" ]]; then
        echo "  PASS  $1"; pass=$((pass+1))
    else
        echo "  FAIL  $1"; echo "        expected: $2"; echo "        actual:   $3"; fail=$((fail+1))
    fi
}

# Create the input archives independently of the packaging code under test.
make_zip() { # path file1 contents1 ...
    "$PYTHON" -c '
import sys, zipfile
out = sys.argv[1]
with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED) as z:
    args = sys.argv[2:]
    for i in range(0, len(args), 2):
        z.writestr(args[i], args[i + 1])
' "$@"
}

# ---------------------------------------------------------------- scenario 1
# A creator who grouped their model into several archives (a multi-storey building set).
scenario_grouped() {
    local dir="${ROOT}/grouped"; mkdir -p "$dir"
    make_zip "${dir}/BUILDING_LV1.zip" floor1.stl "level one mesh"
    make_zip "${dir}/BUILDING_LV2.zip" floor2.stl "level two mesh"
    make_zip "${dir}/BUILDING_XTRAS.zip" extra.stl "extras mesh"
    cat > "${dir}/src.json" <<'JSON'
{"id":176982,"name":"a multi-storey building set","files":{"items":[
 {"filename":"BUILDING_LV1.zip","size":1},
 {"filename":"BUILDING_LV2.zip","size":1},
 {"filename":"BUILDING_XTRAS.zip","size":1}]}}
JSON
    compress_non_json_assets "$dir" "${dir}/src.json" 176982 >/dev/null 2>&1
    local got; got="$(cd "$dir" && ls *.zip 2>/dev/null | sort | tr '\n' ' ')"
    check "grouped: all three creator archives kept separate" \
          "BUILDING_LV1.zip BUILDING_LV2.zip BUILDING_XTRAS.zip " "$got"
    check "grouped: no merged model archive created" \
          "0" "$(cd "$dir" && ls The_Last_Hearth_Inn.zip 2>/dev/null | wc -l | tr -d ' ')"
    check "grouped: contents intact inside a kept archive" \
          "floor1.stl" "$("$UNZIP_BIN" -Z1 "${dir}/BUILDING_LV1.zip" 2>/dev/null | tr -d '\r')"
}

# ---------------------------------------------------------------- scenario 2
# The common case: loose meshes, which must still be packed into one archive.
scenario_loose() {
    local dir="${ROOT}/loose"; mkdir -p "$dir"
    printf 'mesh a' > "${dir}/part-a.stl"
    printf 'mesh b' > "${dir}/part-b.stl"
    cat > "${dir}/src.json" <<'JSON'
{"id":105546,"name":"Junk Barricades","files":{"items":[
 {"filename":"part-a.stl","size":6},
 {"filename":"part-b.stl","size":6}]}}
JSON
    compress_non_json_assets "$dir" "${dir}/src.json" 105546 >/dev/null 2>&1
    check "loose: packed into one model archive" \
          "Junk_Barricades.zip" "$(cd "$dir" && ls *.zip 2>/dev/null | tr '\n' ' ' | sed 's/ $//')"
    check "loose: both meshes inside it" \
          "part-a.stl part-b.stl" \
          "$("$UNZIP_BIN" -Z1 "${dir}/Junk_Barricades.zip" 2>/dev/null | tr -d '\r' | sort | tr '\n' ' ' | sed 's/ $//')"
}

# ---------------------------------------------------------------- scenario 3
# Mixed: creator archives plus loose extras. Archives kept, extras packed.
scenario_mixed() {
    local dir="${ROOT}/mixed"; mkdir -p "$dir"
    make_zip "${dir}/Bases.zip" base.stl "a base"
    printf 'readme' > "${dir}/notes.pdf"
    cat > "${dir}/src.json" <<'JSON'
{"id":96892,"name":"Example Model B","files":{"items":[
 {"filename":"Bases.zip","size":1},
 {"filename":"notes.pdf","size":6}]}}
JSON
    compress_non_json_assets "$dir" "${dir}/src.json" 96892 >/dev/null 2>&1
    local got; got="$(cd "$dir" && ls *.zip 2>/dev/null | sort | tr '\n' ' ' | sed 's/ $//')"
    check "mixed: creator archive kept AND extras packed" \
          "Bases.zip Example_Model_B.zip" "$got"
    check "mixed: kept archive still holds its own file" \
          "base.stl" "$("$UNZIP_BIN" -Z1 "${dir}/Bases.zip" 2>/dev/null | tr -d '\r')"
}

# ---------------------------------------------------------------- scenario 4
# The opt-out must restore the old single-archive behaviour exactly.
scenario_optout() {
    local dir="${ROOT}/optout"; mkdir -p "$dir"
    make_zip "${dir}/LV1.zip" floor1.stl "level one"
    make_zip "${dir}/LV2.zip" floor2.stl "level two"
    cat > "${dir}/src.json" <<'JSON'
{"id":1,"name":"Old Behaviour","files":{"items":[
 {"filename":"LV1.zip","size":1},{"filename":"LV2.zip","size":1}]}}
JSON
    PRESERVE_DECLARED_ZIPS=0 compress_non_json_assets "$dir" "${dir}/src.json" 1 >/dev/null 2>&1
    check "opt-out: merged back into a single archive" \
          "Old_Behaviour.zip" "$(cd "$dir" && ls *.zip 2>/dev/null | tr '\n' ' ' | sed 's/ $//')"
    check "opt-out: both meshes merged in" \
          "floor1.stl floor2.stl" \
          "$("$UNZIP_BIN" -Z1 "${dir}/Old_Behaviour.zip" 2>/dev/null | tr -d '\r' | sort | tr '\n' ' ' | sed 's/ $//')"
}

# ---------------------------------------------------------------- scenario 5
# Re-running must not redo a finished grouped model.
scenario_resume() {
    local dir="${ROOT}/resume"; mkdir -p "$dir"
    make_zip "${dir}/A.zip" a.stl "a"
    make_zip "${dir}/B.zip" b.stl "b"
    cat > "${dir}/src.json" <<'JSON'
{"id":7,"name":"Resume Test","files":{"items":[
 {"filename":"A.zip","size":1},{"filename":"B.zip","size":1}]}}
JSON
    if model_assets_already_archived "$dir" "${dir}/src.json" 7 "Resume Test"; then
        check "resume: grouped model recognised as finished" "done" "done"
    else
        check "resume: grouped model recognised as finished" "done" "re-download"
    fi
    rm -f "${dir}/B.zip"
    if model_assets_already_archived "$dir" "${dir}/src.json" 7 "Resume Test"; then
        check "resume: missing archive still counts as unfinished" "unfinished" "done"
    else
        check "resume: missing archive still counts as unfinished" "unfinished" "unfinished"
    fi
}

echo "=== preserve-declared-zips behaviour ==="
scenario_grouped
scenario_loose
scenario_mixed
scenario_optout
scenario_resume
echo
echo "passed: $pass   failed: $fail"
[[ "$fail" -eq 0 ]]
