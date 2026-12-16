#!/bin/bash
# Shared archive-layout resolution for Bulk Downloader.
#
# Single source of truth for the hierarchical archive layout so Step 1,
# Step 2 and the migration can never develop divergent directory shapes.
#
# Layout:
#   <workspace>/models/<Creator Name>/<Model Name>/STL/     (STL files + ZIP archives)
#   <workspace>/models/<Creator Name>/<Model Name>/Images/  (preview images)
#   <workspace>/models/<Creator Name>/<Model Name>/model_<id>.json
#   <workspace>/models/_metadata/   (Step-1 working metadata)
#   <workspace>/models/_downloaded/ (download-history ledgers)
#
# Legacy flat layout (still recognized everywhere):
#   <workspace>/stl_files/<id>_<Model Name>/…
#   <workspace>/model_<id>.json  (Step-1 working metadata)
#   <batch folder>/_downloaded/  (legacy history ledger)
#
# Folder names are HUMAN-READABLE: spaces and valid Unicode are preserved.
# Only what Windows cannot store is removed; reserved device names are made
# safe; collisions (including case-insensitive ones) fall back to appending
# the stable numeric model ID.

# Windows reserved device names, case-insensitive (with or without extension).
_is_windows_reserved_name() {
    local lower="$1"
    lower="${lower%%.*}"
    lower="${lower^^}"
    case "$lower" in
        CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9]) return 0 ;;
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
# - the component is capped so <workspace>/models/<c>/<m>/STL/<file>.part
#   still fits comfortably inside the classic 260-char Windows path budget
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

# Creator folder name from a model's OWN metadata (never from GUI state).
# Recognized shapes, in order of trust: creator.name, creator.username,
# profile.name, profile.username, author. Fallback: Unknown Creator.
layout_creator_from_metadata() { # $1 = metadata json file -> name on stdout
    local json_file="$1"
    local name=""
    if [[ -n "$JQ_CMD" && -f "$json_file" ]]; then
        name="$($JQ_CMD -r '
            [ (.creator.name // "")
            , (.creator.username // "")
            , (.profile.name // "")
            , (.profile.username // "")
            , (.author // "")
            , (if (.creator | type) == "string" then .creator else "" end)
            ]
            | map(select(type == "string" and length > 0))
            | .[0] // ""' "$json_file" 2>/dev/null)"
    fi
    name="$(layout_trim "$name")"
    local cleaned
    if [[ -z "$name" ]]; then
        cleaned="Unknown Creator"
    else
        cleaned="$(sanitize_display_folder_name "$name")"
        [[ -z "$cleaned" ]] && cleaned="Unknown Creator"
    fi
    printf '%s' "$cleaned"
}

# True when a directory already belongs to the given model id (its compact
# JSON lives directly inside it). Used to adopt an existing directory instead
# of minting a colliding name.
_dir_belongs_to_model() { # $1 = dir, $2 = model id
    [[ -f "$1/model_$2.json" ]] || [[ -f "$1/STL/../model_$2.json" ]]
}

# Case-insensitive collision check for one path component inside a parent.
# Returns the ACTUAL existing name (any casing) when a case-insensitive match
# exists, else nothing.
find_ci_sibling() { # $1 = parent dir, $2 = component name
    local parent="$1" want="$2" entry=""
    [[ -d "$parent" ]] || return 1
    shopt -s nullglob
    for entry in "$parent"/*; do
        entry="${entry##*/}"
        if [[ "${entry,,}" == "${want,,}" ]]; then
            shopt -u nullglob
            printf '%s' "$entry"
            return 0
        fi
    done
    shopt -u nullglob
    return 1
}

# True when the directory contains any model_<id>.json stamp (any model).
# compgen -G performs real pathname expansion — [[ -e ]] does not glob.
_dir_has_any_model_stamp() {
    compgen -G "$1/model_*.json" > /dev/null
}

# Resolve (and create) the destination model directory for one model under
# the new layout: models/<Creator>/<Model>[_<id>]/.
# The directory claims its identity IMMEDIATELY by writing model_<id>.json
# (later overwritten by the enriched compact writer): this makes resume runs
# adopt their own directory again and lets a different model that merely
# shares the display name be disambiguated with the stable numeric id.
# Collision policy: same-directory-same-model adopts; a DIFFERENT model with
# the same display name (including case-insensitive matches on Windows)
# gets the stable numeric id appended so both survive.
layout_resolve_model_dir() { # $1 = models root, $2 = model id, $3 = metadata json
    local models_root="$1" model_id="$2" json_file="$3"
    local creator_dir="" model_name="" existing="" model_dir=""

    creator_dir="$(sanitize_display_folder_name "$(layout_creator_from_metadata "$json_file")")"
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
# Returns 1 when no existing directory matches (nothing claimed yet).
layout_peek_model_dir() { # $1 = models root, $2 = model id, $3 = metadata json
    local models_root="$1" model_id="$2" json_file="$3"
    local creator_dir="" model_name="" existing="" candidate=""

    creator_dir="$(sanitize_display_folder_name "$(layout_creator_from_metadata "$json_file")")"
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

# Workspace-level well-known directories.
layout_models_dir() { printf '%s/models' "$1"; }
layout_metadata_dir() { printf '%s/models/_metadata' "$1"; }
layout_history_dir() { printf '%s/models/_downloaded' "$1"; }
