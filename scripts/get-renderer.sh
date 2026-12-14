#!/usr/bin/env bash
#
# deepcool-get-renderer — install the DeepCool desktop UI assets (once).
#
# The UI is DeepCool's proprietary Electron renderer, shipped inside their
# official app for Windows (app.asar). Those files are NOT part of this
# project, so we extract them from a copy of the official app that you own:
#
#   * a Wine-installed DeepCool app (auto-detected), or
#   * the official installer (DeepCool-*-setup.exe in ~/Downloads), or
#   * any path you pass: an app.asar, a DeepCool install dir, or a setup .exe
#
# Result: ~/.local/share/deepcool-linux/renderer (picked up automatically)
#
set -euo pipefail

TARGET="${DEEPCOOL_RENDERER:-$HOME/.local/share/deepcool-linux/renderer}"
TMP=""
trap '[ -n "$TMP" ] && rm -rf "$TMP" 2>/dev/null || true' EXIT

if ! command -v node >/dev/null 2>&1; then
  echo "deepcool-get-renderer: Node.js >= 18 is required (sudo apt install nodejs)." >&2
  exit 1
fi

find_app_asar() {
  local base="${WINEPREFIX:-$HOME/.wine}/drive_c"
  local p
  for p in \
    "$base/DeepCool/resources/app.asar" \
    "$base/Program Files/DeepCool/resources/app.asar" \
    "$base/Program Files (x86)/DeepCool/resources/app.asar"; do
    if [ -f "$p" ]; then echo "$p"; return 0; fi
  done
  return 1
}

find_setup_exe() {
  find "$HOME/Downloads" "$HOME/.cache" -maxdepth 2 -type f \
    -iname 'DeepCool*setup*.exe' 2>/dev/null | head -1
}

unpack_installer() {
  local exe="$1"
  command -v 7z >/dev/null 2>&1 || {
    echo "7z (p7zip) is required to unpack Windows installers: sudo apt install p7zip-full" >&2
    exit 1
  }
  TMP="$(mktemp -d)"
  echo "Unpacking installer: $exe"
  7z x -y -o"$TMP" "$exe" >/dev/null 2>&1 || {
    echo "Could not unpack $exe with 7z." >&2
    exit 1
  }
  local found
  found="$(find "$TMP" -type f -name app.asar | head -1)"
  [ -n "$found" ] || { echo "No app.asar found inside $exe." >&2; exit 1; }
  echo "$found"
}

ASAR=""
ARG="${1:-}"

if [ -n "$ARG" ]; then
  if [ -d "$ARG" ]; then ARG="$ARG/resources/app.asar"; fi
  case "$ARG" in
    *.asar)
      [ -f "$ARG" ] || { echo "file not found: $ARG" >&2; exit 1; }
      ASAR="$ARG"
      ;;
    *.exe)
      [ -f "$ARG" ] || { echo "file not found: $ARG" >&2; exit 1; }
      ASAR="$(unpack_installer "$ARG")"
      ;;
    *)
      echo "unsupported path (expected app.asar, a DeepCool install dir, or a setup .exe): $ARG" >&2
      exit 1
      ;;
  esac
else
  ASAR="$(find_app_asar || true)"
  if [ -z "$ASAR" ]; then
    SETUP="$(find_setup_exe || true)"
    if [ -n "$SETUP" ]; then
      echo "Found installer: $SETUP"
      exec "$0" "$SETUP"
    fi
    cat >&2 <<'MSG'
Could not find the DeepCool app.

You need one copy of the official DeepCool app for Windows (you own it):
  * download it from https://www.deepcool.com (your cooler's support page)
  * install it with Wine:  wine DeepCool-x.y.z-setup.exe
  * then run this command again — it is detected automatically

Or point it anywhere:
  deepcool-get-renderer /path/to/app.asar
  deepcool-get-renderer /path/to/DeepCool-install-dir
  deepcool-get-renderer /path/to/DeepCool-setup.exe
MSG
    exit 1
  fi
fi

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
echo "Extracting renderer from: $ASAR"
node "$SCRIPT_DIR/asar-extract.js" "$ASAR" out/renderer "$TARGET"

if [ ! -f "$TARGET/index.html" ]; then
  echo "Extraction finished but $TARGET/index.html is missing — unexpected asar layout." >&2
  exit 1
fi

echo "Done. UI assets ready in: $TARGET"
echo "Now run: deepcool-linux"
