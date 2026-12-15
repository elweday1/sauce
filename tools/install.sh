#!/usr/bin/env bash
# Universal one-command Sauce installer across Arch, Fedora/Nobara, Debian/Ubuntu, Nix, and generic Linux.
#
# Usage:
#   ./tools/install.sh [--full | --core] [--system] [--no-build] [--yes]
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
MODE="full"
SYSTEM_INSTALL=0
NO_BUILD=0
ASSUME_YES=0

usage() {
  cat <<'EOF'
Usage: tools/install.sh [OPTIONS]

Options:
  --full       Install Sauce host core + all official modules (default)
  --core       Install only the module-free Sauce host core
  --system     Also install system-wide via sudo make install-core / install-system
  --no-build   Skip npm install + build steps (use prebuilt dist/)
  --yes        Do not prompt when printing package hints
  -h, --help   Show this help message
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --full) MODE="full" ;;
    --core) MODE="core" ;;
    --system) SYSTEM_INSTALL=1 ;;
    --no-build) NO_BUILD=1 ;;
    --yes|-y) ASSUME_YES=1 ;;
    -h|--help) usage; exit 0 ;;
    *)
      echo "[sauce install] Unknown option: $1" >&2
      usage >&2
      exit 1
      ;;
  esac
  shift
done

detect_distro() {
  if [[ -r /etc/os-release ]]; then
    # shellcheck disable=SC1091
    . /etc/os-release
    local id_all="${ID:-} ${ID_LIKE:-}"
    case "$id_all" in
      *fedora*|*nobara*|*rhel*|*centos*) echo "fedora" ;;
      *arch*|*cachyos*|*endeavour*|*manjaro*) echo "arch" ;;
      *debian*|*ubuntu*|*pop*) echo "debian" ;;
      *nixos*) echo "nixos" ;;
      *) echo "generic" ;;
    esac
  else
    echo "generic"
  fi
}

DISTRO="$(detect_distro)"
MISSING=()
for cmd in gcc pkg-config node npm gjs; do
  if ! command -v "$cmd" >/dev/null 2>&1; then
    MISSING+=("$cmd")
  fi
done
if command -v pkg-config >/dev/null 2>&1; then
  pkg-config --exists gtk4 2>/dev/null || MISSING+=("gtk4-devel")
  pkg-config --exists gtk4-layer-shell-0 2>/dev/null || MISSING+=("gtk4-layer-shell")
  pkg-config --exists wayland-protocols 2>/dev/null || MISSING+=("wayland-protocols")
fi

if [[ ${#MISSING[@]} -gt 0 ]]; then
  echo "[sauce install] Missing required build/runtime dependencies (${DISTRO}): ${MISSING[*]}" >&2
  case "$DISTRO" in
    fedora)
      echo "  Run: sudo dnf install gcc make nodejs npm pkgconf-pkg-config gjs gtk4-devel gtk4-layer-shell-devel libsoup3 wayland-devel wayland-protocols-devel libxkbcommon-devel pam-devel" >&2
      ;;
    arch)
      echo "  Run: sudo pacman -S --needed base-devel nodejs npm pkgconf gjs gtk4 gtk4-layer-shell libsoup3 wayland wayland-protocols libxkbcommon pam" >&2
      ;;
    debian)
      echo "  Run: sudo apt install build-essential nodejs npm pkg-config gjs libgtk-4-dev libgtk4-layer-shell-dev gir1.2-gtk-4.0 gir1.2-gtk4layershell-1.0 gir1.2-soup-3.0 libwayland-dev wayland-protocols libxkbcommon-dev libpam0g-dev" >&2
      ;;
    nixos)
      echo "  Run: nix develop  (or nix profile install .#sauce-desktop)" >&2
      ;;
    *)
      echo "  Install: gcc, make, nodejs, npm, pkg-config, gjs, gtk4, gtk4-layer-shell, libsoup3, wayland-protocols, libxkbcommon, pam." >&2
      ;;
  esac
  if [[ "$ASSUME_YES" -eq 0 ]]; then
    exit 1
  fi
fi

cd "$ROOT"

if [[ "$NO_BUILD" -eq 0 ]]; then
  if [[ ! -d "$ROOT/node_modules" ]]; then
    echo "[sauce install] Installing Node build dependencies..."
    npm ci --no-audit --no-fund || npm install --no-audit --no-fund
  fi
  echo "[sauce install] Building Sauce bundles, native C helpers, and modules..."
  node tools/cli.mjs build
fi

INSTALL_ARGS=(--no-build)
if [[ "$MODE" == "core" ]]; then
  INSTALL_ARGS+=(--core)
fi

echo "[sauce install] Installing user CLI, session wrapper, compositor configs, and systemd units (${MODE})..."
node tools/cli.mjs install "${INSTALL_ARGS[@]}"

if [[ "$SYSTEM_INSTALL" -eq 1 ]]; then
  MAKE_TARGET="install-system"
  [[ "$MODE" == "core" ]] && MAKE_TARGET="install-core"
  echo "[sauce install] Performing system-wide install via sudo make ${MAKE_TARGET}..."
  sudo make PREFIX=/usr "$MAKE_TARGET"
fi

echo "[sauce install] Running idempotent workstation setup (settings, portals, checks)..."
node tools/cli.mjs setup

echo ""
echo "[sauce install] Complete! (${MODE} mode)"
echo "  - Start a Wayland session:       sauce-session auto"
echo "  - Configure greeter (optional):  sudo sauce module setup greeter install"
echo "  - Launch Settings / OOBE anytime: sauce settings   |   sauce call oobe open"
