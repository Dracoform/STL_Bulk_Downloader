#!/bin/bash
# Shared archive-layout resolution for Bulk Downloader.
#
# Single source of truth for the hierarchical archive layout so Step 1,
# Step 2 and the migration can never develop divergent directory shapes.
#
# The CONFIGURED WORKSPACE IS THE ARCHIVE ROOT. Whatever directory the user
# selected — regardless of its name — directly contains the creator folders:
#
#   <workspace>/<Creator Name>/<Model Name>/STL/     (STL files + ZIP archives)
#   <workspace>/<Creator Name>/<Model Name>/Images/  (preview images)
#   <workspace>/<Creator Name>/<Model Name>/model_<id>.json
#   <workspace>/_metadata/   (Step-1 working metadata)
#   <workspace>/_downloaded/ (download-history ledgers)
#
# Legacy layouts (still recognized; the migration relocates them):
#   <workspace>/stl_files/<id>_<Model Name>/…          (original flat tree)
#   <workspace>/model_<id>.json                        (Step-1 legacy metadata)
#   <batch folder>/_downloaded/                        (legacy history ledger)
#   <workspace>/models/<Creator>/…                     (malformed alpha.28
#      structure: an extra directory level; repaired by the migration, and
#      read-only recognized by Step 2 so nothing re-downloads before repair)
#
# Folder names are HUMAN-READABLE: spaces and valid Unicode are preserved.
# Only what Windows cannot store is removed; reserved device names are made
# safe; collisions (including case-insensitive ones) fall back to appending
# the stable numeric model ID.

# Windows reserved device names, case-insensitive (with or without extension).
# Matched via per-character case classes: ${var^^} is bash 4.0+ and macOS
# /bin/bash is bash 3.2, where the expansion is a fatal bad substitution.
_is_windows_reserved_name() {
    local base="${1%%.*}"
    case "$base" in
        [Cc][Oo][Nn]|[Pp][Rr][Nn]|[Aa][Uu][Xx]|[Nn][Uu][Ll]|[Cc][Oo][Mm][1-9]|[Ll][Pp][Tt][1-9]) return 0 ;;
        *) return 1 ;;
    esac
}

# Whitespace trim that does not depend on the caller's helpers.
layout_trim() {
    local value="$1"
    while [[ "$value" == [[:space:]]* ]]; do value="${value#?}"; done
    while [[ "$value" == *[[:space:]] ]]; do value="${value%?}"; done
    printf '%s' "$value"
}

# Sanitize ONE path component for display while keeping it readable.
# - control characters and Windows-invalid characters are removed
# - whitespace and valid Unicode are preserved
# - trailing dots/spaces are trimmed (Windows cannot store them)
# - reserved device names get a trailing underscore
# - the component is capped so <workspace>/<c>/<m>/STL/<file>.part still fits
#   comfortably inside the classic 260-char Windows path budget
sanitize_display_folder_name() {
    local cleaned="$1"

    # Control characters (including tab/newline) become a space; DEL removed.
    cleaned="${cleaned//$'\t'/ }"
    cleaned="${cleaned//$'\n'/ }"
    cleaned="${cleaned//$'\r'/ }"
    cleaned="${cleaned//[[:cntrl:]]/}"

    # Windows-invalid characters. The backslash cannot appear inside a bash
    # bracket expression (it is the escape character there), so it is removed
    # separately — the same rule _sanitize_core already follows.
    local invalid='[<>:"/|?*]'
    cleaned="${cleaned//$invalid/}"
    cleaned="${cleaned//\\/}"
    cleaned="${cleaned//\//}"

    while [[ "$cleaned" == *"  "* ]]; do cleaned="${cleaned//  / }"; done
    while [[ "$cleaned" == [[:space:]]* ]]; do cleaned="${cleaned#?}"; done
    while [[ "$cleaned" == *[[:space:]] ]]; do cleaned="${cleaned%?}"; done
    while [[ "$cleaned" == *[.\ ] ]]; do cleaned="${cleaned%?}"; done

    if [[ -z "$cleaned" ]]; then
        printf 'unnamed'
        return
    fi

    if _is_windows_reserved_name "$cleaned"; then
        cleaned="${cleaned}_"
    fi

    # Path-length safety: reserve room for <Model>/STL/<long file name>.part
    # inside the model folder and <Creator>/<Model>/ depth, keeping every
    # absolute path well under the classic 260-character Windows budget even
    # before long-path handling.
    if [[ ${#cleaned} -gt 96 ]]; then
        cleaned="${cleaned:0:96}"
        while [[ "$cleaned" == *[.\ ] ]]; do cleaned="${cleaned%?}"; done
        [[ -z "$cleaned" ]] && cleaned="unnamed"
    fi

    printf '%s' "$cleaned"
}

# Creator name from a model's OWN metadata (never from GUI state).
# Covers every creator shape observed in MMF catalog and object metadata:
# nested objects (creator/profile/author/owner/user) and the flat
# snake_case catalog fields (creator_name/creator_username).
# Prints "SOURCE<TAB>NAME" where SOURCE is metadata|index|unknown — command
# substitution runs in a subshell, so a plain variable cannot carry the
# source back to the caller.
# $1 = metadata json file, $2 = model id (enables the creator-index fallback)
# $3 = OPTIONAL output variable name (printf -v style): sets $3 to the folder
#      name and LAYOUT_CREATOR_SOURCE in the CALLING shell — needed because
#      plain command substitution cannot propagate the source. Without $3 the
#      result is printed as "source<TAB>name" on stdout.
layout_creator_from_metadata() { # -> "source<TAB>name" on stdout (or -v mode)
    local json_file="$1" model_id="${2:-}" outvar="${3:-}"
    local name="" source="unknown" cleaned=""
    if [[ -n "$JQ_CMD" && -f "$json_file" ]]; then
        name="$($JQ_CMD -r '
            [ (.creator.name // "")
            , (.creator.display_name // "")
            , (.creator.username // "")
            , (.creator_name // "")
            , (.creator_username // "")
            , (.profile.name // "")
            , (.profile.display_name // "")
            , (.profile.username // "")
            , (if (.author | type) == "string" then .author else (.author.name // .author.username // "") end)
            , (.owner.name // .owner.username // "")
            , (.user.name // .user.username // "")
            , (.artist // "")
            ]
            | map(select(type == "string" and length > 0))
            | .[0] // ""' "$json_file" 2>/dev/null)"
    fi
    name="$(layout_trim "$name")"
    if [[ -n "$name" ]]; then
        cleaned="$(sanitize_display_folder_name "$name")"
    fi
    if [[ -n "$cleaned" && "$cleaned" != "unnamed" ]]; then
        source="metadata"
        if [[ -n "$outvar" ]]; then
            LAYOUT_CREATOR_SOURCE="metadata"
            printf -v "$outvar" '%s' "$cleaned"
            return
        fi
        printf 'metadata\t%s' "$cleaned"
        return
    fi

    # Authenticated catalog index fallback: the Electron main process records
    # the creator of every catalog model it loads into _metadata/creator_index
    # .json. This is data from the user's own authenticated library — never a
    # GUI-selection substitute; entire-library downloads resolve the same way.
    local index="${MMF_CREATOR_INDEX:-}"
    if [[ -z "$index" && -n "${MODELS_ROOT:-}" ]]; then
        index="$MODELS_ROOT/_metadata/creator_index.json"
    fi
    if [[ -n "$model_id" && -n "$JQ_CMD" && -n "$index" && -f "$index" ]]; then
        name="$($JQ_CMD -r --arg id "$model_id" '
            .models[$id].name // .models[$id] // ""' "$index" 2>/dev/null)"
        name="$(layout_trim "$name")"
        cleaned="$(sanitize_display_folder_name "$name")"
        if [[ -n "$cleaned" && "$cleaned" != "unnamed" ]]; then
            source="index"
            if [[ -n "$outvar" ]]; then
                LAYOUT_CREATOR_SOURCE="index"
                printf -v "$outvar" '%s' "$cleaned"
                return
            fi
            printf 'index\t%s' "$cleaned"
            return
        fi
    fi

    if [[ -n "$outvar" ]]; then
        LAYOUT_CREATOR_SOURCE="unknown"
        printf -v "$outvar" '%s' "Unknown Creator"
        return
    fi
    printf 'unknown\tUnknown Creator'
}

# True when the directory contains any model_<id>.json stamp (any model).
# compgen -G performs real pathname expansion — [[ -e ]] does not glob.
_dir_has_any_model_stamp() {
    compgen -G "$1/model_*.json" > /dev/null
}

# Case-insensitive collision check for one path component inside a parent.
# Returns the ACTUAL existing name (any casing) when a case-insensitive match
# exists, else nothing.
find_ci_sibling() { # $1 = parent dir, $2 = component name
    local parent="$1" want="$2" entry=""
    # ${var,,} is bash 4.0+; lowercase via tr is portable (macOS bash 3.2).
    local want_lower entry_lower
    want_lower="$(printf '%s' "$want" | LC_ALL=C tr '[:upper:]' '[:lower:]')"
    [[ -d "$parent" ]] || return 1
    shopt -s nullglob
    for entry in "$parent"/*; do
        entry="${entry##*/}"
        entry_lower="$(printf '%s' "$entry" | LC_ALL=C tr '[:upper:]' '[:lower:]')"
        if [[ "$entry_lower" == "$want_lower" ]]; then
            shopt -u nullglob
            printf '%s' "$entry"
            return 0
        fi
    done
    shopt -u nullglob
    return 1
}

# Resolve (and create) the destination model directory for one model under
# the archive layout: <workspace>/<Creator>/<Model>[_<id>]/.
# The directory claims its identity IMMEDIATELY by writing model_<id>.json
# (later overwritten by the enriched compact writer): this makes resume runs
# adopt their own directory again and lets a different model that merely
# shares the display name be disambiguated with the stable numeric id.
# Collision policy: same-directory-same-model adopts; a DIFFERENT model with
# the same display name (including case-insensitive matches on Windows)
# gets the stable numeric id appended so both survive.
layout_resolve_model_dir() { # $1 = workspace root, $2 = model id, $3 = metadata json
    local models_root="$1" model_id="$2" json_file="$3"
    local creator_raw="" creator_dir="" model_name="" existing="" model_dir=""

    creator_raw="$(layout_creator_from_metadata "$json_file" "$model_id")"
    LAYOUT_CREATOR_SOURCE="${creator_raw%%$'\t'*}"
    creator_dir="$(sanitize_display_folder_name "${creator_raw#*$'\t'}")"
    [[ -z "$creator_dir" ]] && creator_dir="Unknown Creator"

    model_name="$($JQ_CMD -r '.name // ""' "$json_file" 2>/dev/null)"
    model_name="$(sanitize_display_folder_name "$(layout_trim "$model_name")")"
    [[ -z "$model_name" ]] && model_name="unnamed_model"

    local creator_path="$models_root/$creator_dir"
    mkdir -p "$creator_path" || { printf ''; return 1; }

    model_dir="$creator_path/$model_name"
    if [[ -d "$model_dir" ]]; then
        if [[ -f "$model_dir/model_$model_id.json" ]] || ! _dir_has_any_model_stamp "$model_dir"; then
            layout_claim_model_dir "$model_dir" "$model_id" "$json_file" || return 1
            printf '%s' "$model_dir"
            return 0
        fi
        # Same name, different model: stable id disambiguates.
        model_dir="${creator_path}/${model_name}_${model_id}"
        layout_claim_model_dir "$model_dir" "$model_id" "$json_file" || return 1
        printf '%s' "$model_dir"
        return 0
    fi

    existing="$(find_ci_sibling "$creator_path" "$model_name")"
    if [[ -n "$existing" ]]; then
        if [[ -f "$creator_path/$existing/model_$model_id.json" ]] || ! _dir_has_any_model_stamp "$creator_path/$existing"; then
            layout_claim_model_dir "$creator_path/$existing" "$model_id" "$json_file" || return 1
            printf '%s' "$creator_path/$existing"
            return 0
        fi
        model_dir="${creator_path}/${model_name}_${model_id}"
        layout_claim_model_dir "$model_dir" "$model_id" "$json_file" || return 1
        printf '%s' "$model_dir"
        return 0
    fi

    layout_claim_model_dir "$model_dir" "$model_id" "$json_file" || return 1
    printf '%s' "$model_dir"
}

# Creates the directory and stamps the owning model id into it (unless the
# stamp already exists — never overwrite existing content).
layout_claim_model_dir() {
    local dir="$1" model_id="$2" json_file="$3"
    if ! mkdir -p "$dir"; then
        return 1
    fi
    if [[ ! -e "$dir/model_$model_id.json" && -f "$json_file" ]]; then
        cp -f -- "$json_file" "$dir/model_$model_id.json" 2>/dev/null || true
    fi
    return 0
}

# Lookup WITHOUT creating anything: where WOULD this model live right now?
# Prints the existing directory when one matches, prints nothing otherwise.
layout_peek_model_dir() { # $1 = workspace root, $2 = model id, $3 = metadata json
    local models_root="$1" model_id="$2" json_file="$3"
    local creator_raw="" creator_dir="" model_name="" existing="" candidate=""

    creator_raw="$(layout_creator_from_metadata "$json_file" "$model_id")"
    creator_dir="$(sanitize_display_folder_name "${creator_raw#*$'\t'}")"
    [[ -z "$creator_dir" ]] && creator_dir="Unknown Creator"

    model_name="$($JQ_CMD -r '.name // ""' "$json_file" 2>/dev/null)"
    model_name="$(sanitize_display_folder_name "$(layout_trim "$model_name")")"
    [[ -z "$model_name" ]] && model_name="unnamed_model"

    candidate="$models_root/$creator_dir/$model_name"
    if [[ -d "$candidate" ]]; then
        if [[ -f "$candidate/model_$model_id.json" ]] || ! _dir_has_any_model_stamp "$candidate"; then
            printf '%s' "$candidate"
            return 0
        fi
        candidate="${models_root}/${creator_dir}/${model_name}_${model_id}"
        [[ -d "$candidate" ]] && printf '%s' "$candidate"
        return 0
    fi
    existing="$(find_ci_sibling "$models_root/$creator_dir" "$model_name")" || existing=""
    if [[ -n "$existing" ]]; then
        candidate="$models_root/$creator_dir/$existing"
        if [[ -f "$candidate/model_$model_id.json" ]] || ! _dir_has_any_model_stamp "$candidate"; then
            printf '%s' "$candidate"
            return 0
        fi
        candidate="${models_root}/${creator_dir}/${model_name}_${model_id}"
        [[ -d "$candidate" ]] && printf '%s' "$candidate"
        return 0
    fi
    return 1
}

# Workspace-level well-known directories. The configured workspace IS the
# archive root; no extra directory level is ever appended, whatever the
# workspace folder happens to be named.
layout_models_dir() { printf '%s' "$1"; }
layout_metadata_dir() { printf '%s/_metadata' "$1"; }
layout_history_dir() { printf '%s/_downloaded' "$1"; }
