#!/usr/bin/env bash
# Installs native `shell-greeter` as the system `greetd` boot login screen (replacing dms-greeter).
# Usage: sudo ./scripts/install-greeter.sh [username]
set -euo pipefail

if [[ "${EUID:-$(id -u)}" -ne 0 ]]; then
  echo "Run with sudo: sudo $0 ${USER:-}" >&2
  exit 1
fi

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
TARGET_USER="${1:-${SUDO_USER:-}}"
TARGET_HOME=""
if [[ -n "$TARGET_USER" ]]; then
  TARGET_HOME="$(getent passwd "$TARGET_USER" | cut -d: -f6 || true)"
fi

if [[ ! -f "$ROOT/dist/shell.js" ]]; then
  echo "[shell-greeter] dist/shell.js missing — run 'npm run build' first." >&2
  exit 1
fi

echo "[shell-greeter] Installing world-readable greeter runtime into /usr/local/lib/shell ..."
install -dm755 /usr/local/lib/shell/dist/native /usr/local/lib/shell/bin /usr/local/lib/shell/assets/fonts
install -m644 "$ROOT/dist/shell.js" /usr/local/lib/shell/dist/shell.js
install -m755 "$ROOT/bin/shell-greeter" /usr/local/lib/shell/bin/shell-greeter
ln -sf /usr/local/lib/shell/bin/shell-greeter /usr/local/bin/shell-greeter

if [[ -f "$ROOT/node_modules/svelte-gjs/dist/native/libwayland_blur.so" ]]; then
  install -m755 "$ROOT/node_modules/svelte-gjs/dist/native/libwayland_blur.so" /usr/local/lib/shell/dist/native/libwayland_blur.so
fi
if [[ -d "$ROOT/assets/fonts" ]]; then
  cp -a "$ROOT/assets/fonts/." /usr/local/lib/shell/assets/fonts/
  chmod -R a+rX /usr/local/lib/shell/assets
fi

# Sync user's active wallpaper & theme style into /var/cache/shell-greeter/
install -dm755 /var/cache/shell-greeter
if [[ -n "$TARGET_HOME" ]]; then
  WP_STATE="$TARGET_HOME/.local/state/shell/wallpaper_state.json"
  if [[ -f "$WP_STATE" ]]; then
    WP_PATH="$(python3 -c 'import json,sys; d=json.load(open(sys.argv[1])); d=d.get("data",d) if isinstance(d,dict) else {}; print(d.get("currentPath") or d.get("path") or "")' "$WP_STATE" 2>/dev/null || true)"
    if [[ -n "$WP_PATH" && -f "$WP_PATH" ]]; then
      cp -f "$WP_PATH" /var/cache/shell-greeter/wallpaper
      chmod 644 /var/cache/shell-greeter/wallpaper
      echo "[shell-greeter] Synced wallpaper: $WP_PATH"
    fi
  fi
  THEME_STATE="$TARGET_HOME/.local/state/shell/theme_state.json"
  if [[ -f "$THEME_STATE" ]]; then
    STYLE="$(python3 -c 'import json,sys; d=json.load(open(sys.argv[1])); d=d.get("data",d) if isinstance(d,dict) else {}; print(d.get("style") or "glass")' "$THEME_STATE" 2>/dev/null || true)"
    printf '%s\n' "${STYLE:-glass}" > /var/cache/shell-greeter/style
    chmod 644 /var/cache/shell-greeter/style
    echo "[shell-greeter] Synced theme style: ${STYLE:-glass}"
  fi
fi

# Install Wayland session entry for Shell on Niri (preserving user's custom niri launcher if present)
install -dm755 /usr/share/wayland-sessions
SESSION_EXEC="niri-session"
if [[ -n "$TARGET_HOME" && -x "$TARGET_HOME/.local/bin/start-dux-niri" ]]; then
  SESSION_EXEC="$TARGET_HOME/.local/bin/start-dux-niri"
fi
cat > /usr/share/wayland-sessions/shell-niri.desktop <<EOF
[Desktop Entry]
Name=Shell on Niri
Comment=Native GTK4 + Wayland Desktop Shell on Niri
Exec=$SESSION_EXEC
Type=Application
DesktopNames=niri
EOF

# Install greetd Niri config & validate before touching config.toml
install -dm755 /etc/greetd
install -m644 "$ROOT/greeter/niri.kdl" /etc/greetd/shell-niri.kdl
/usr/bin/niri validate -c /etc/greetd/shell-niri.kdl

if [[ -f /etc/greetd/config.toml && ! -f /etc/greetd/config.toml.bak-dms ]]; then
  cp -a /etc/greetd/config.toml /etc/greetd/config.toml.bak-dms
  echo "[shell-greeter] Backed up previous config to /etc/greetd/config.toml.bak-dms"
fi

cat > /etc/greetd/config.toml <<'EOF'
[terminal]
vt = 1

[default_session]
command = "/usr/bin/niri -c /etc/greetd/shell-niri.kdl -- /usr/local/bin/shell-greeter"
user = "greeter"
EOF

chmod 644 /etc/greetd/config.toml
echo "[shell-greeter] Installed cleanly! Next boot will launch native shell-greeter."
echo "                Rollback anytime: sudo cp /etc/greetd/config.toml.bak-dms /etc/greetd/config.toml"
