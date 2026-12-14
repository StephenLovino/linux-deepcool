#!/usr/bin/env bash
#
# build-deb.sh — build the deepcool-linux .deb package.
#
#   ./packaging/build-deb.sh
#   ./packaging/build-deb.sh --renderer /path/to/renderer   (optional)
#
# If the UI assets are found (repo renderer/, ~/.local/share/deepcool-linux/
# renderer, or --renderer / $DEEPCOOL_RENDERER), they are bundled into
# /opt/deepcool-linux/renderer so the package works out of the box.
# Otherwise the package is built without them and the user runs
# deepcool-get-renderer after install.
#
set -euo pipefail

REPO="$(cd "$(dirname "$0")/.." && pwd)"
cd "$REPO"

VERSION="$(sed -n 's/^[[:space:]]*"version":[[:space:]]*"\([^"]*\)".*/\1/p' package.json | head -1)"
[ -n "$VERSION" ] || { echo "cannot read version from package.json" >&2; exit 1; }

PKG="deepcool-linux"
ARCH="all"
OUT="$REPO/dist"

RENDERER_SRC="${DEEPCOOL_RENDERER_SRC:-}"
while [ $# -gt 0 ]; do
  case "$1" in
    --renderer) RENDERER_SRC="${2:-}"; shift 2 ;;
    *) echo "unknown option: $1" >&2; exit 1 ;;
  esac
done
if [ -z "$RENDERER_SRC" ]; then
  for c in "$REPO/renderer" \
           "$HOME/.local/share/deepcool-linux/renderer" \
           "${DEEPCOOL_RENDERER:-}"; do
    if [ -n "$c" ] && [ -f "$c/index.html" ]; then RENDERER_SRC="$c"; break; fi
  done
fi

STAGE="$(mktemp -d)"
trap 'rm -rf "$STAGE" 2>/dev/null || true' EXIT
ROOT="$STAGE/root"

# --- app ---
install -Dm755 bin/deepcool-linux                       "$ROOT/usr/bin/deepcool-linux"
install -Dm755 scripts/get-renderer.sh                  "$ROOT/usr/bin/deepcool-get-renderer"
install -Dm644 src/deepcool-ui.js                       "$ROOT/opt/deepcool-linux/src/deepcool-ui.js"
install -Dm644 src/ak500s.js                            "$ROOT/opt/deepcool-linux/src/ak500s.js"
install -Dm644 NOTICE.md                                "$ROOT/opt/deepcool-linux/NOTICE.md"
install -Dm644 udev/99-deepcool-linux.rules             "$ROOT/opt/deepcool-linux/udev/99-deepcool-linux.rules"
install -Dm644 packaging/systemd/deepcool-linux.service "$ROOT/usr/lib/systemd/user/deepcool-linux.service"

# --- desktop integration ---
install -Dm644 data/deepcool-linux.desktop              "$ROOT/usr/share/applications/deepcool-linux.desktop"
install -Dm644 data/io.github.stephenlovino.DeepCoolLinux.metainfo.xml \
        "$ROOT/usr/share/metainfo/io.github.stephenlovino.DeepCoolLinux.metainfo.xml"
install -Dm644 data/icons/hicolor/scalable/apps/io.github.stephenlovino.DeepCoolLinux.svg \
        "$ROOT/usr/share/icons/hicolor/scalable/apps/io.github.stephenlovino.DeepCoolLinux.svg"
install -Dm644 data/icons/hicolor/symbolic/apps/io.github.stephenlovino.DeepCoolLinux-symbolic.svg \
        "$ROOT/usr/share/icons/hicolor/symbolic/apps/io.github.stephenlovino.DeepCoolLinux-symbolic.svg"

# --- docs ---
install -Dm644 COPYING                                  "$ROOT/usr/share/doc/$PKG/copyright"
install -Dm644 README.md                                "$ROOT/usr/share/doc/$PKG/README.md"
install -Dm644 docs/reverse-engineering.md              "$ROOT/usr/share/doc/$PKG/reverse-engineering.md"

# --- renderer (optional; proprietary assets, only if the user has them) ---
if [ -n "$RENDERER_SRC" ]; then
  echo "Bundling renderer from: $RENDERER_SRC"
  mkdir -p "$ROOT/opt/deepcool-linux/renderer"
  cp -a "$RENDERER_SRC/." "$ROOT/opt/deepcool-linux/renderer/"
else
  echo "NOTE: building without UI assets."
  echo "      After install, run: deepcool-get-renderer"
fi

# --- Debian control files ---
mkdir -p "$ROOT/DEBIAN"
sed "s/@VERSION@/$VERSION/g" packaging/deb/DEBIAN/control > "$ROOT/DEBIAN/control"
install -m755 packaging/deb/DEBIAN/postinst "$ROOT/DEBIAN/postinst"
install -m755 packaging/deb/DEBIAN/postrm   "$ROOT/DEBIAN/postrm"

# --- build ---
mkdir -p "$OUT"
DEB="$OUT/${PKG}_${VERSION}_${ARCH}.deb"
dpkg-deb --build --root-owner-group "$ROOT" "$DEB"

echo
dpkg-deb --info "$DEB"
echo
echo "Built: $DEB"
echo "Install with: sudo apt install $DEB"
