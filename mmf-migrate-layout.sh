#!/bin/bash
# Bulk Downloader — explicit migration to the hierarchical archive layout.
#
# The CONFIGURED WORKSPACE IS THE ARCHIVE ROOT:
#   target:  <workspace>/<Creator>/<Model>/{STL,Images}/model_<id>.json
#            <workspace>/_metadata/  <workspace>/_downloaded/
#
# Sources handled (all moved, never re-downloaded):
#   flat:        <workspace>/stl_files/<id>_<Model Name>/… (+ model_*.json)
#   alpha.28:    <workspace>/models/<Creator>/<Model>/…  (extra directory
#                level produced by the alpha.28 layout; repaired by moving
#                creator folders and metadata/history up one level)
#
# Modes:
#   --preview <workspace>   Print the plan; change nothing. Exit 3 = nothing to migrate.
#   --apply <workspace>     Execute the plan; resumable via a journal.
#
# Safety properties:
#   - moves (never re-downloads); creator ZIPs are moved byte-for-byte
#   - NEVER overwrites or deletes conflicting files; conflicts are recorded
#   - every completed unit is journaled; interrupted runs resume from the
#     journal and re-check remaining files (moves are idempotent)
#   - stays inside the workspace (paths are resolved and joined locally)
#   - a legacy model directory is removed only when it is empty afterwards

set -u

RED='\033[0;31m'; GREEN='\033[0;32m'; BLUE='\033[0;34m'
YELLOW='\033[1;33m'; CYAN='\033[0m'; NC='\033[0m'

script_source="${BASH_SOURCE[0]}"
[[ "$script_source" == */* ]] || script_source="./$script_source"
SCRIPT_DIR="$(CDPATH= cd -- "$(dirname "$script_source")" && pwd -P)" || exit 90
source "$SCRIPT_DIR/mmf-layout.sh" || exit 90

MODE="${1:-}"
WORKSPACE="${2:-}"
MODE="${MODE/--/}"
case "$MODE" in
    preview|apply) ;;
    *) echo "usage: $0 --preview|--apply <workspace>" >&2; exit 2 ;;
esac

WORKSPACE="${WORKSPACE%/}"
if [[ -z "$WORKSPACE" || ! -d "$WORKSPACE" ]]; then
    echo "Workspace folder not found: ${WORKSPACE:-<empty>}" >&2
    exit 2
fi
WORKSPACE="$(CDPATH= cd -- "$WORKSPACE" && pwd -P)"

JQ_CMD="${JQ_CMD:-$(command -v jq || true)}"
if [[ -x "$SCRIPT_DIR/jq.exe" && -z "$JQ_CMD" ]]; then JQ_CMD="$SCRIPT_DIR/jq.exe"; fi
if [[ -x "$SCRIPT_DIR/jq" && -z "$JQ_CMD" ]]; then JQ_CMD="$SCRIPT_DIR/jq"; fi
export JQ_CMD

MODELS_ROOT="$(layout_models_dir "$WORKSPACE")"
METADATA_DIR="$(layout_metadata_dir "$WORKSPACE")"
HISTORY_DIR="$(layout_history_dir "$WORKSPACE")"
LEGACY_STL_ROOT="$WORKSPACE/stl_files"
LEGACY_MODELS_ROOT="$WORKSPACE/models"
JOURNAL="$METADATA_DIR/migration_journal.tsv"

mkdir -p "$METADATA_DIR" "$HISTORY_DIR"

planned=0; conflicts=0; units=0
plan_lines=()
# Preview claims: destination -> claiming model id. A newline-separated
# "<dest><TAB><id>" string instead of an associative array: declare -A is
# bash 4.0+ and macOS /bin/bash is bash 3.2, where it is a fatal error.
# Last write for a destination wins, matching array semantics.
PREVIEW_CLAIMED=""
preview_claimed_by() { # $1 = destination -> prints the claiming model id or ""
    local needle="$1" dest id claimed=""
    while IFS=$'\t' read -r dest id; do
        [[ "$dest" == "$needle" ]] && claimed="$id"
    done <<< "$PREVIEW_CLAIMED"
    printf '%s' "$claimed"
}

# Journaled, idempotent move of ONE file/dir. Returns 0 when the source is
# in place at the destination afterwards (a vanished source counts as done:
# an earlier interrupted run already moved it).
journal_move() { # $1 = source, $2 = destination dir, $3 = unit key, $4 = kind
    local src="$1" destdir="$2" unit="$3" kind="$4" base dest target
    [[ -e "$src" ]] || return 0
    base="${src##*/}"
    dest="$destdir/$base"
    if [[ -e "$dest" ]]; then
        # Same name already at the destination: only a byte-identical file
        # may be discarded; anything else stays and is reported as a conflict.
        if [[ -f "$src" && -f "$dest" ]] && cmp -s "$src" "$dest"; then
            if [[ "$MODE" == "apply" ]]; then
                rm -f -- "$src"
                printf 'done\t%s\t%s\n' "$src" "$dest" >> "$JOURNAL"
            else
                planned=$((planned + 1))
            fi
            return 0
        fi
        if [[ "$MODE" == "apply" ]]; then
            printf 'conflict\t%s\t%s\n' "$src" "$dest" >> "$JOURNAL"
        fi
        plan_lines+=("CONFLICT: $src already exists at destination ($dest)")
        conflicts=$((conflicts + 1))
        return 1
    fi
    if [[ "$MODE" == "apply" ]]; then
        mkdir -p "$destdir" || return 1
        if ! mv -f -- "$src" "$dest"; then
            printf 'failed\t%s\t%s\n' "$src" "$dest" >> "$JOURNAL"
            return 1
        fi
        printf 'done\t%s\t%s\n' "$src" "$dest" >> "$JOURNAL"
    else
        planned=$((planned + 1))
        plan_lines+=("MOVE ($kind): $src")
        plan_lines+=("  ->  $dest")
    fi
    return 0
}

migrate_model_dir() { # $1 = legacy model dir, $2 = model id
    local legacy_dir="$1" model_id="$2"
    local json_file="" meta=""
    local dest="" files_moved=0 unit_fail=0

    # Metadata for the creator/model name: Step-1 file (new or legacy
    # location) first, then the compact JSON that lives in the folder.
    for meta in "$METADATA_DIR/model_${model_id}.json" "$WORKSPACE/model_${model_id}.json" \
                "$legacy_dir/model_${model_id}.json"; do
        if [[ -f "$meta" ]]; then json_file="$meta"; break; fi
    done

    local creator_name="Unknown Creator" model_name=""
    if [[ -n "$json_file" && -n "$JQ_CMD" ]]; then
        creator_name="$(layout_creator_from_metadata "$json_file")"
        creator_name="${creator_name#*$'\t'}"
        model_name="$($JQ_CMD -r '.name // ""' "$json_file" 2>/dev/null)"
        model_name="$(sanitize_display_folder_name "$(layout_trim "$model_name")")"
    fi
    [[ -z "$model_name" ]] && model_name="unnamed_model"

    if [[ "$MODE" == "apply" ]]; then
        dest="$(layout_resolve_model_dir "$MODELS_ROOT" "$model_id" "${json_file:-$legacy_dir/model_${model_id}.json}")"
        if [[ -z "$dest" ]]; then
            plan_lines+=("FAILED: could not resolve destination for model $model_id")
            conflicts=$((conflicts + 1))
            return 1
        fi
    else
        # Preview simulates what apply would do: a display-name collision
        # within one creator (a different model id already claiming the
        # destination, in this run or on disk) resolves to <Model>_<id>.
        dest="$MODELS_ROOT/$creator_name/$model_name"
        preview_claim="$(preview_claimed_by "$dest")"
        if [[ ! -e "$dest" && -n "$preview_claim" && "$preview_claim" != "$model_id" ]]; then
            dest="${dest}_${model_id}"
        fi
        if [[ -e "$dest" && ! -f "$dest/model_${model_id}.json" ]]; then
            dest="${dest}_${model_id}"
        fi
        PREVIEW_CLAIMED="$PREVIEW_CLAIMED"$'\n'"$dest"$'\t'"$model_id"
    fi

    plan_lines+=("UNIT: $legacy_dir")
    plan_lines+=("  ->  $dest")

    if [[ "$MODE" == "apply" ]]; then
        mkdir -p "$dest/STL" "$dest/Images" || { conflicts=$((conflicts + 1)); return 1; }
    fi

    # Files and archives -> STL/, images -> Images/, compact JSON stays at the
    # model root, working ledger -> _metadata/. Original byte content is
    # preserved (mv, not re-download). The legacy images/ folder is handled by
    # its dedicated loop below, never as a bulk "asset".
    local f lower
    shopt -s nullglob
    for f in "$legacy_dir"/*; do
        [[ -e "$f" ]] || continue
        case "${f##*/}" in
            model_*.json|*.json.part|images) continue ;;
            _missing_supplementary_assets.txt)
                if journal_move "$f" "$METADATA_DIR" "$model_id" ledger; then files_moved=$((files_moved + 1)); else unit_fail=1; fi
                # The ledger is renamed to the id-keyed name in _metadata.
                if [[ "$MODE" == "apply" && -f "$METADATA_DIR/_missing_supplementary_assets.txt" ]] \
                        && [[ ! -f "$METADATA_DIR/${model_id}_missing_supplementary_assets.txt" ]]; then
                    mv -f -- "$METADATA_DIR/_missing_supplementary_assets.txt" \
                             "$METADATA_DIR/${model_id}_missing_supplementary_assets.txt" || true
                fi
                continue ;;
        esac
        # Case-insensitive extension match via per-character case classes:
        # ${var,,} is bash 4.0+ and macOS /bin/bash is bash 3.2.
        case "${f##*/}" in
            *.[Jj][Pp][Gg]|*.[Jj][Pp][Ee][Gg]|*.[Pp][Nn][Gg]|*.[Ww][Ee][Bb][Pp]|*.[Gg][Ii][Ff]|*.[Bb][Mm][Pp])
                if journal_move "$f" "$dest/Images" "$model_id" image; then files_moved=$((files_moved + 1)); else unit_fail=1; fi ;;
            *)
                if journal_move "$f" "$dest/STL" "$model_id" asset; then files_moved=$((files_moved + 1)); else unit_fail=1; fi ;;
        esac
    done
    for f in "$legacy_dir/images"/* "$legacy_dir/images"/.*; do
        [[ -e "$f" ]] || continue
        base="${f##*/}"
        [[ "$base" == "." || "$base" == ".." ]] && continue
        if journal_move "$f" "$dest/Images" "$model_id" image; then files_moved=$((files_moved + 1)); else unit_fail=1; fi
    done
    shopt -u nullglob

    if [[ "$MODE" == "apply" ]]; then
        # Only an EMPTY legacy directory is removed — after every file moved.
        if [[ "$unit_fail" -eq 0 ]]; then
            rmdir "$legacy_dir/images" 2>/dev/null || true
            rmdir "$legacy_dir" 2>/dev/null || true
        fi
        plan_lines+=("  moved $files_moved item(s)$( [[ "$unit_fail" -eq 1 ]] && printf ' (conflicts remain)' )")
    fi
    units=$((units + 1))
    [[ "$unit_fail" -eq 0 ]]
}

already_done() { # $1 = source path
    [[ -f "$JOURNAL" ]] || return 1
    awk -F'\t' -v s="$1" '$1 == "done" && $2 == s { found=1 } END { exit found ? 0 : 1 }' "$JOURNAL"
}

# --- plan -------------------------------------------------------------------

# Phase 0 — repair the malformed alpha.28 structure. alpha.28 appended an
# extra "models/" level inside the workspace; the configured workspace is the
# archive root, so every creator folder, the working metadata and the history
# move up exactly one level. Model directories keep their inner STL/Images
# structure — they are MOVED WHOLE, so nothing is re-verified, re-downloaded
# or re-packed, and creator ZIPs stay byte-for-byte.
repair_alpha28_phase() {
    [[ -d "$LEGACY_MODELS_ROOT" ]] || return 0
    local creator="" child="" dest=""
    shopt -s nullglob
    for creator in "$LEGACY_MODELS_ROOT"/*/; do
        creator="${creator%/}"
        [[ -d "$creator" ]] || continue
        case "${creator##*/}" in _*|.*) continue ;; esac
        dest="$WORKSPACE/${creator##*/}"
        if [[ ! -e "$dest" ]]; then
            if [[ "$MODE" == "apply" ]]; then
                mkdir -p "$WORKSPACE" || return 1
                if mv -f -- "$creator" "$dest"; then
                    printf 'done\t%s\t%s\n' "$creator" "$dest" >> "$JOURNAL"
                    plan_lines+=("REPAIR (alpha.28 creator): ${creator##*/} moved up one level")
                else
                    printf 'failed\t%s\t%s\n' "$creator" "$dest" >> "$JOURNAL"
                    plan_lines+=("FAILED: could not move ${creator} up to ${dest}")
                    conflicts=$((conflicts + 1))
                fi
            else
                plan_lines+=("REPAIR (alpha.28 creator): ${creator##*/} moves up one level")
                planned=$((planned + 1))
            fi
            continue
        fi
        # The creator folder exists at the root (flat or already repaired):
        # move each model directory into it, conflict-safe (journal_move
        # counts each planned unit itself).
        for child in "$creator"/*/; do
            child="${child%/}"
            [[ -d "$child" ]] || continue
            journal_move "$child" "$dest" alpha28 model || conflicts=$((conflicts + 1))
        done
        rmdir "$creator" 2>/dev/null || true
    done
    # alpha.28 metadata and history join the root-level locations.
    for f in "$LEGACY_MODELS_ROOT"/_metadata/*; do
        [[ -e "$f" ]] || continue
        journal_move "$f" "$METADATA_DIR" alpha28 metadata || conflicts=$((conflicts + 1))
    done
    for f in "$LEGACY_MODELS_ROOT"/_downloaded/*; do
        [[ -e "$f" ]] || continue
        journal_move "$f" "$HISTORY_DIR" alpha28 history || conflicts=$((conflicts + 1))
    done
    # Only an EMPTY alpha.28 models/ directory is removed; the emptied
    # _metadata/_downloaded subdirectories go first.
    if [[ "$MODE" == "apply" && -d "$LEGACY_MODELS_ROOT" ]]; then
        rmdir "$LEGACY_MODELS_ROOT/_metadata" "$LEGACY_MODELS_ROOT/_downloaded" 2>/dev/null || true
        if [[ -z "$(ls -A "$LEGACY_MODELS_ROOT" 2>/dev/null)" ]]; then
            rmdir "$LEGACY_MODELS_ROOT" 2>/dev/null || true
            plan_lines+=("REPAIR: empty alpha.28 models/ directory removed")
        else
            plan_lines+=("REPAIR: alpha.28 models/ still contains items that were not moved (see conflicts above)")
            conflicts=$((conflicts + 1))
        fi
    fi
    shopt -u nullglob
}

declare -a legacy_dirs=()
if [[ -d "$LEGACY_STL_ROOT" ]]; then
    shopt -s nullglob
    for d in "$LEGACY_STL_ROOT"/*; do
        [[ -d "$d" ]] || continue
        id=""
        # Regexes in variables: bash 3.2 rejects unquoted parentheses in the
        # =~ right-hand side; variable-held patterns behave identically
        # everywhere and preserve BASH_REMATCH capture semantics.
        legacy_id_re='^([0-9]+)_'
        legacy_model_re='^model_([0-9]+)$'
        if [[ "${d##*/}" =~ $legacy_id_re ]]; then id="${BASH_REMATCH[1]}"
        elif [[ "${d##*/}" =~ $legacy_model_re ]]; then id="${BASH_REMATCH[1]}"
        fi
        [[ -n "$id" ]] && legacy_dirs+=("$d")
    done
    shopt -u nullglob
fi

if [[ "$MODE" == "apply" ]]; then
    touch "$JOURNAL"
fi

# Phase 0: repair the malformed alpha.28 structure (extra models/ level).
repair_alpha28_phase

for d in "${legacy_dirs[@]-}"; do
    [[ -n "$d" ]] || continue
    # Model-id extraction via =~ with a variable-held ERE instead of
    # GNU-sed \+ quantifiers: BSD sed (macOS) treats \+ as a literal plus,
    # which made every flat legacy dir unrecognizable and turned the whole
    # migration into a silent no-op there.
    id=""
    case "${d##*/}" in
        model_*) legacy_plain_re='^model_([0-9]+)$' ;;
        *)       legacy_plain_re='^([0-9]+)_' ;;
    esac
    [[ "${d##*/}" =~ $legacy_plain_re ]] && id="${BASH_REMATCH[1]}"
    [[ -n "$id" ]] || continue
    if already_done "$d"; then
        continue
    fi
    planned=$((planned + 1))
    migrate_model_dir "$d" "$id"
done

# Legacy workspace-level metadata files move into _metadata/ (no overwrite).
shopt -s nullglob
for f in "$WORKSPACE"/model_*.json "$WORKSPACE"/model_*.json.part; do
    [[ -f "$f" ]] || continue
    if [[ "$MODE" == "apply" ]]; then
        journal_move "$f" "$METADATA_DIR" metadata metadata || conflicts=$((conflicts + 1))
    else
        plan_lines+=("MOVE (metadata): $f")
        plan_lines+=("  ->  $METADATA_DIR/${f##*/}")
    fi
    planned=$((planned + 1))
done
shopt -u nullglob

# Legacy per-batch history ledgers merge into the shared models/_downloaded/.
shopt -s nullglob
for f in "$WORKSPACE"/_downloaded/*.json "$WORKSPACE"/*_*/_downloaded/*.json; do
    [[ -f "$f" ]] || continue
    case "$f" in "$HISTORY_DIR"/*) continue ;; esac
    if [[ "$MODE" == "apply" ]]; then
        if journal_move "$f" "$HISTORY_DIR" history history; then :; else conflicts=$((conflicts + 1)); fi
    else
        plan_lines+=("MOVE (history): $f")
        plan_lines+=("  ->  $HISTORY_DIR/${f##*/}")
    fi
    planned=$((planned + 1))
done
shopt -u nullglob

if [[ "$MODE" == "preview" ]]; then
    if [[ "$planned" -eq 0 ]]; then
        echo "NOTHING TO MIGRATE: no flat-archive models found under $LEGACY_STL_ROOT"
        exit 3
    fi
    echo -e "${BLUE}Migration preview — $planned item(s) in $units model unit(s), $conflicts conflict(s)${NC}"
    echo ""
    for line in "${plan_lines[@]-}"; do printf '%s\n' "$line"; done
    echo ""
    echo "Nothing has been changed. Run again with --apply to execute this plan."
    [[ "$conflicts" -eq 0 ]] && exit 0 || exit 4
fi

# apply
echo -e "${BLUE}Migration finished: $planned item(s), $units model unit(s), $conflicts conflict(s).${NC}"
for line in "${plan_lines[@]-}"; do printf '%s\n' "$line"; done
if [[ "$conflicts" -gt 0 ]]; then
    echo -e "${YELLOW}Conflicting files were NOT overwritten; they remain in the flat tree.${NC}"
    exit 4
fi
# A fully applied migration removes the now-empty legacy tree (rmdir only:
# anything still inside is kept and reported by the journal).
if [[ -d "$LEGACY_STL_ROOT" ]]; then
    if [[ -z "$(ls -A "$LEGACY_STL_ROOT" 2>/dev/null)" ]]; then
        rmdir "$LEGACY_STL_ROOT" 2>/dev/null || true
    else
        echo -e "${YELLOW}stl_files/ still contains items that were not migrated (see conflicts above).${NC}"
    fi
fi
exit 0
