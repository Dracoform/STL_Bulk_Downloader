# A shell library shared by desktop preflight and Step 2.
archive_system() {
    /usr/bin/uname -s
}

is_windows_archive_host() {
    case "$(archive_system)" in
        MINGW*|MSYS*|CYGWIN*) return 0 ;;
        *) return 1 ;;
    esac
}

resolve_archive_tool() {
    local tool="$1" candidate
    for candidate in "/usr/bin/$tool" "/bin/$tool"; do
        if [[ -f "$candidate" && -x "$candidate" ]]; then
            printf '%s\n' "$candidate"
            return 0
        fi
    done

    candidate="$(type -P "$tool")" || return 1
    case "$candidate" in
        /*) ;;
        [a-zA-Z]:[\\/]* ) is_windows_archive_host || return 1 ;;
        *) return 1 ;;
    esac
    [[ -f "$candidate" && -x "$candidate" ]] || return 1
    printf '%s\n' "$candidate"
}

resolve_bundled_zip_executable() {
    is_windows_archive_host || return 1
    local candidate
    for candidate in "$SCRIPT_DIR/tools/zip.exe" "$SCRIPT_DIR/zip.exe"; do
        if [[ -f "$candidate" && -x "$candidate" ]]; then
            printf '%s\n' "$candidate"
            return 0
        fi
    done
    return 1
}

is_nonstandard_zip_executable() {
    case "$1" in
        *[mM][iI][kK][tT][eE][xX]*) return 0 ;;
        *) return 1 ;;
    esac
}

resolve_zip_executable() {
    local candidate
    if candidate="$(resolve_bundled_zip_executable)"; then
        printf '%s\n' "$candidate"
        return 0
    fi
    candidate="$(resolve_archive_tool zip)" || return 1
    is_nonstandard_zip_executable "$candidate" && return 1
    printf '%s\n' "$candidate"
}

resolve_bundled_unzip_executable() {
    is_windows_archive_host || return 1
    local candidate
    for candidate in "$SCRIPT_DIR/tools/unzip.exe" "$SCRIPT_DIR/unzip.exe"; do
        if [[ -f "$candidate" && -x "$candidate" ]]; then
            printf '%s\n' "$candidate"
            return 0
        fi
    done

    return 1
}

resolve_unzip_executable() {
    local candidate
    if candidate="$(resolve_bundled_unzip_executable)"; then
        printf '%s\n' "$candidate"
        return 0
    fi
    resolve_archive_tool unzip
}

resolve_step2_archive_tools() {
    local zip_path unzip_path
    zip_path="$(resolve_zip_executable)" && unzip_path="$(resolve_unzip_executable)" || return 1
    printf '%s\n%s\n' "$zip_path" "$unzip_path"
}
