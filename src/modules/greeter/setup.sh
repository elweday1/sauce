#!/usr/bin/env bash
# Self-contained, hardened setup hook for the optional `greeter` module.
# Invoked generically via:
#   sauce module setup greeter [install [user] | uninstall]
set -euo pipefail

MODULE_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="${SHELL_ROOT:-$(cd "$MODULE_DIR/../../.." && pwd)}"

ACTION="${1:-install}"
if [[ "$ACTION" == "install" || "$ACTION" == "uninstall" ]]; then
  shift || true
else
  ACTION="install"
fi

if [[ "${EUID:-$(id -u)}" -ne 0 ]]; then
  echo "[greeter] Root privileges required. Run via: sauce module setup greeter $ACTION $*" >&2
  exit 1
fi

if [[ "$ACTION" == "uninstall" ]]; then
  echo "[greeter] Removing greetd integration..."
  if [[ -f /etc/greetd/config.toml.bak-shell ]]; then
    mv -f /etc/greetd/config.toml.bak-shell /etc/greetd/config.toml
    chmod 644 /etc/greetd/config.toml
    echo "[greeter] Restored previous /etc/greetd/config.toml from backup."
  else
    echo "[greeter] Note: /etc/greetd/config.toml.bak-shell not found; leaving /etc/greetd/config.toml untouched."
  fi
  rm -f /etc/greetd/shell-niri.kdl /usr/share/wayland-sessions/shell-niri.desktop \
    /usr/share/wayland-sessions/sauce-niri.desktop \
    /usr/share/wayland-sessions/sauce-hyprland.desktop \
    /usr/share/wayland-sessions/sauce-strata.desktop
  rm -f /etc/systemd/system/greetd.service.d/10-sauce-silent-vt.conf
  rmdir --ignore-fail-on-non-empty /etc/systemd/system/greetd.service.d 2>/dev/null || true
  if command -v systemctl >/dev/null 2>&1; then
    systemctl daemon-reload 2>/dev/null || true
  fi
  if [[ -L /usr/local/bin/shell-greeter ]]; then
    rm -f /usr/local/bin/shell-greeter
  fi
  if [[ -L /usr/local/bin/shell ]] && [[ "$(readlink /usr/local/bin/shell)" == /usr/local/lib/shell/* ]]; then
    rm -f /usr/local/bin/shell
  fi
  rm -rf /usr/local/lib/shell /var/cache/shell-greeter
  echo "[greeter] Uninstalled cleanly."
  exit 0
fi

TARGET_USER="${1:-${SUDO_USER:-}}"
if [[ -n "$TARGET_USER" ]]; then
  if [[ "$TARGET_USER" == "root" ]] || [[ ! "$TARGET_USER" =~ ^[a-z_][a-z0-9_-]*\$?$ ]]; then
    echo "[greeter] Ignoring invalid or privileged target user: $TARGET_USER" >&2
    TARGET_USER=""
  fi
fi

TARGET_HOME=""
if [[ -n "$TARGET_USER" ]]; then
  TARGET_HOME="$(getent passwd -- "$TARGET_USER" | cut -d: -f6 || true)"
fi

if [[ ! -f "$ROOT/dist/greeter.js" && ! -f "$ROOT/dist/shell.js" ]]; then
  echo "[greeter] Built bundles missing — run 'sauce build' first." >&2
  exit 1
fi

SHELL_EXE="${SHELL_BIN:-$ROOT/dist/sauce}"
if [[ ! -x "$SHELL_EXE" && -x "$ROOT/bin/sauce" ]]; then
  SHELL_EXE="$ROOT/bin/sauce"
fi
if [[ ! -x "$SHELL_EXE" && -x "$ROOT/dist/shell" ]]; then
  SHELL_EXE="$ROOT/dist/shell"
fi
if [[ ! -x "$SHELL_EXE" && -x "$ROOT/bin/shell" ]]; then
  SHELL_EXE="$ROOT/bin/shell"
fi
if [[ ! -x "$SHELL_EXE" ]]; then
  echo "[greeter] Compiled 'sauce' binary missing ($SHELL_EXE) — run 'sauce build' first." >&2
  exit 1
fi

echo "[greeter] Installing root-owned isolated greeter runtime into /usr/local/lib/shell ..."
rm -rf /usr/local/lib/shell
install -dm755 \
  /usr/local/lib/shell/dist/native \
  /usr/local/lib/shell/dist/chunks \
  /usr/local/lib/shell/dist/modules \
  /usr/local/lib/shell/bin \
  /usr/local/lib/shell/assets/fonts

for f in greeter.js shell.js svelte-compiler.js manifest.json; do
  if [[ -f "$ROOT/dist/$f" ]]; then
    install -m644 "$ROOT/dist/$f" "/usr/local/lib/shell/dist/$f"
  fi
done

if [[ -d "$ROOT/dist/chunks" ]]; then
  # Never use `cp -a` (preserves unprivileged ownership -> greeter LPE!)
  cp -rL --no-preserve=ownership,mode "$ROOT/dist/chunks/." /usr/local/lib/shell/dist/chunks/
fi
if [[ -d "$ROOT/dist/modules" ]]; then
  cp -rL --no-preserve=ownership,mode "$ROOT/dist/modules/." /usr/local/lib/shell/dist/modules/
fi

install -m755 "$SHELL_EXE" /usr/local/lib/shell/bin/shell

# Clean up any legacy /usr/local/bin/shell symlink so we NEVER shadow /usr/bin/shell!
if [[ -L /usr/local/bin/shell ]] && [[ "$(readlink /usr/local/bin/shell)" == /usr/local/lib/shell/* ]]; then
  rm -f /usr/local/bin/shell
fi
if [[ -L /usr/local/bin/shell-greeter ]]; then
  rm -f /usr/local/bin/shell-greeter
fi

if [[ -f "$ROOT/dist/native/libwayland_blur.so" ]]; then
  install -m755 "$ROOT/dist/native/libwayland_blur.so" /usr/local/lib/shell/dist/native/libwayland_blur.so
fi
if [[ -f "$ROOT/dist/native/wayland" ]]; then
  install -m755 "$ROOT/dist/native/wayland" /usr/local/lib/shell/dist/native/wayland
elif [[ -f "$ROOT/dist/native/shell-wayland" ]]; then
  install -m755 "$ROOT/dist/native/shell-wayland" /usr/local/lib/shell/dist/native/wayland
fi
if [[ -d "$ROOT/assets/fonts" ]]; then
  cp -rL --no-preserve=ownership,mode "$ROOT/assets/fonts/." /usr/local/lib/shell/assets/fonts/
fi

# Strictly root-owned & non-writable by non-root across the entire isolated tree
chown -R root:root /usr/local/lib/shell
chmod -R a+rX,go-w /usr/local/lib/shell
chmod 755 /usr/local/lib/shell/bin/shell

# Run untrusted user reads strictly with dropped privileges (never read user paths as root!)
run_as_target() {
  if command -v runuser >/dev/null 2>&1; then
    runuser -u "$TARGET_USER" -- "$@"
  else
    su -s /bin/sh -c 'exec "$@"' -- "$TARGET_USER" sh "$@"
  fi
}

is_valid_image_magic() {
  # Pure POSIX `od` magic-byte verification (zero Node dependency!)
  local hex
  hex="$(od -An -tx1 -N16 "$1" 2>/dev/null | tr -d ' \n' || true)"
  [[ ${#hex} -ge 8 ]] || return 1
  case "$hex" in
    89504e470d0a1a0a*) return 0 ;; # PNG
    ffd8ff*)           return 0 ;; # JPEG
    52494646????????57454250*) return 0 ;; # WEBP
    474946383761*|474946383961*) return 0 ;; # GIF
    424d*)             return 0 ;; # BMP
    ????????66747970*) return 0 ;; # AVIF/HEIF/ISOBMFF
    ff0a*|0000000c4a584c20*) return 0 ;; # JXL
    49492a00*|4d4d002a*) return 0 ;; # TIFF
  esac
  return 1
}

# Sync user's active wallpaper & theme style into /var/cache/shell-greeter/ for zero-flash handoff
install -dm755 /var/cache/shell-greeter
if [[ -n "$TARGET_USER" && -n "$TARGET_HOME" && -d "$TARGET_HOME" ]] && id -u -- "$TARGET_USER" >/dev/null 2>&1; then
  WP_STATE="$TARGET_HOME/.local/state/shell/wallpaper_state.json"
  if run_as_target sh -c 'test ! -L "$1" && test -f "$1" && test -r "$1"' -- "$WP_STATE"; then
    WP_PATH="$(run_as_target gjs -m -e '
      import GLib from "gi://GLib?version=2.0";
      const p = ARGV[0];
      const [ok, bytes] = GLib.file_get_contents(p);
      if (ok && bytes) {
        const d = JSON.parse(new TextDecoder().decode(bytes));
        const o = d.data || d;
        const wp = o.currentPath || o.path || "";
        if (typeof wp === "string") print(wp);
      }
    ' "$WP_STATE" 2>/dev/null | head -n1 || true)"
    WP_EXT_LOWER="${WP_PATH##*.}"
    WP_EXT_LOWER="${WP_EXT_LOWER,,}"
    if [[ -n "$WP_PATH" && "$WP_PATH" == /* && "$WP_PATH" != *$'\n'* && "$WP_PATH" != *$'\r'* ]] &&
       [[ "$WP_EXT_LOWER" =~ ^(png|jpe?g|webp|bmp|gif|avif|jxl|tiff?)$ ]] &&
       run_as_target sh -c 'test ! -L "$1" && test -f "$1" && test -r "$1"' -- "$WP_PATH"; then
      WP_MIME_OK=1
      if command -v file >/dev/null 2>&1; then
        WP_MIME="$(run_as_target file --brief --mime-type -- "$WP_PATH" 2>/dev/null || true)"
        if [[ "$WP_MIME" != image/* ]]; then
          WP_MIME_OK=0
        fi
      fi
      if [[ "$WP_MIME_OK" -eq 1 ]]; then
        TMP_WP="$(mktemp /var/cache/shell-greeter/.wallpaper.XXXXXX)"
        # Bounded 64 MiB read strictly with dropped privileges (no pipefail SIGPIPE!)
        if run_as_target head -c 67108865 -- "$WP_PATH" > "$TMP_WP" 2>/dev/null; then
          WP_BYTES="$(wc -c < "$TMP_WP" | tr -d '[:space:]')"
          if [[ "$WP_BYTES" -gt 0 && "$WP_BYTES" -le 67108864 ]] && is_valid_image_magic "$TMP_WP"; then
            chown root:root "$TMP_WP"
            chmod 644 "$TMP_WP"
            mv -f "$TMP_WP" /var/cache/shell-greeter/wallpaper
            echo "[greeter] Synced wallpaper: $WP_PATH"
          else
            rm -f "$TMP_WP"
            echo "[greeter] Skipping wallpaper (failed image validation or >64 MiB): $WP_PATH" >&2
          fi
        else
          rm -f "$TMP_WP"
          echo "[greeter] Skipping wallpaper (unreadable by $TARGET_USER): $WP_PATH" >&2
        fi
      else
        echo "[greeter] Skipping wallpaper (invalid MIME type): $WP_PATH" >&2
      fi
    elif [[ -n "$WP_PATH" ]]; then
      echo "[greeter] Skipping wallpaper (must be a non-symlink regular image file readable by $TARGET_USER): $WP_PATH" >&2
    fi
  fi

  THEME_STATE="$TARGET_HOME/.local/state/shell/theme_state.json"
  if run_as_target sh -c 'test ! -L "$1" && test -f "$1" && test -r "$1"' -- "$THEME_STATE"; then
    STYLE="$(run_as_target gjs -m -e '
      import GLib from "gi://GLib?version=2.0";
      const [ok, bytes] = GLib.file_get_contents(ARGV[0]);
      if (ok && bytes) {
        const d = JSON.parse(new TextDecoder().decode(bytes));
        const o = d.data || d;
        const s = o.style || "glass";
        if (typeof s === "string") print(s);
      }
    ' "$THEME_STATE" 2>/dev/null | head -n1 || true)"
    if [[ ! "$STYLE" =~ ^[A-Za-z0-9_-]{1,64}$ ]]; then
      STYLE="glass"
    fi
    TMP_STYLE="$(mktemp /var/cache/shell-greeter/.style.XXXXXX)"
    printf '%s\n' "$STYLE" > "$TMP_STYLE"
    chown root:root "$TMP_STYLE"
    chmod 644 "$TMP_STYLE"
    mv -f "$TMP_STYLE" /var/cache/shell-greeter/style
    echo "[greeter] Synced theme style: $STYLE"

    # Also sync full theme_state.json (including Material You customPatch palette) so greeter matches lockscreen 1:1
    TMP_THEME="$(mktemp /var/cache/shell-greeter/.theme_state.XXXXXX)"
    if run_as_target head -c 65536 -- "$THEME_STATE" > "$TMP_THEME" 2>/dev/null; then
      chown root:root "$TMP_THEME"
      chmod 644 "$TMP_THEME"
      mv -f "$TMP_THEME" /var/cache/shell-greeter/theme_state.json
      echo "[greeter] Synced theme palette: /var/cache/shell-greeter/theme_state.json"
    else
      rm -f "$TMP_THEME"
    fi
  fi
  # Sync the user's greeter settings (default session, hostname pill, power actions) into a
  # root-owned, sanitized snapshot: the greetd user cannot read ~/.config/shell/settings.json.
  USER_SETTINGS="$TARGET_HOME/.config/shell/settings.json"
  GREETER_CFG="$(run_as_target gjs -m -e '
    import GLib from "gi://GLib?version=2.0";
    try {
      const [ok, bytes] = GLib.file_get_contents(ARGV[0]);
      if (ok && bytes) {
        const d = JSON.parse(new TextDecoder().decode(bytes));
        const o = (d.modules && d.modules.greeter && d.modules.greeter.options) || {};
        const out = {};
        if (typeof o.defaultSession === "string" && /^[A-Za-z0-9 ._\/-]{0,128}$/.test(o.defaultSession)) out.defaultSession = o.defaultSession.trim();
        if (typeof o.showHostname === "boolean") out.showHostname = o.showHostname;
        if (typeof o.showPowerActions === "boolean") out.showPowerActions = o.showPowerActions;
        print(JSON.stringify(out));
      }
    } catch (_e) {}
  ' "$USER_SETTINGS" 2>/dev/null | head -n1 || true)"
  if [[ "$GREETER_CFG" == "{"*"}" ]]; then
    TMP_GCFG="$(mktemp /var/cache/shell-greeter/.greeter.XXXXXX)"
    printf '%s\n' "$GREETER_CFG" > "$TMP_GCFG"
    chown root:root "$TMP_GCFG"
    chmod 644 "$TMP_GCFG"
    mv -f "$TMP_GCFG" /var/cache/shell-greeter/greeter.json
    echo "[greeter] Synced greeter settings: /var/cache/shell-greeter/greeter.json"
  fi
fi

# Suppress VT text/cursor flash during greetd -> Wayland compositor DRM handoff
if [[ -d /etc/systemd/system ]]; then
  install -dm755 /etc/systemd/system/greetd.service.d
  cat > /etc/systemd/system/greetd.service.d/10-sauce-silent-vt.conf <<'EOF'
[Service]
ExecStartPre=-/bin/sh -c "printf '\033[2J\033[H\033[?25l' > /dev/tty1"
StandardInput=tty
StandardOutput=null
StandardError=journal
TTYReset=no
TTYVHangup=no
TTYVTDisallocate=no
EOF
  chmod 644 /etc/systemd/system/greetd.service.d/10-sauce-silent-vt.conf
  if command -v systemctl >/dev/null 2>&1; then
    systemctl daemon-reload 2>/dev/null || true
  fi
fi

SAUCE_SESSION_BIN=""
for cand in "${BINDIR:-}/sauce-session" /usr/bin/sauce-session /usr/local/bin/sauce-session "$TARGET_HOME/.local/bin/sauce-session"; do
  if [[ -n "$cand" && -x "$cand" ]]; then
    SAUCE_SESSION_BIN="$cand"
    break
  fi
done
if [[ -z "$SAUCE_SESSION_BIN" ]] && command -v sauce-session >/dev/null 2>&1; then
  SAUCE_SESSION_BIN="$(command -v sauce-session)"
fi

install -dm755 /usr/share/wayland-sessions
rm -f /usr/share/wayland-sessions/shell-niri.desktop
if [[ -n "${SHELL_SESSION_EXEC:-}" ]] || command -v niri-session >/dev/null 2>&1 || command -v niri >/dev/null 2>&1; then
  SESSION_EXEC="${SHELL_SESSION_EXEC:-${SAUCE_SESSION_BIN:+$SAUCE_SESSION_BIN niri}}"
  SESSION_EXEC="${SESSION_EXEC:-niri-session}"
  if [[ "$SESSION_EXEC" == *$'\n'* || "$SESSION_EXEC" == *$'\r'* || -z "$SESSION_EXEC" ]]; then
    echo "[greeter] Invalid SHELL_SESSION_EXEC (newlines/empty disallowed)" >&2
    exit 1
  fi
  cat > /usr/share/wayland-sessions/sauce-niri.desktop <<EOF
[Desktop Entry]
Name=Sauce (Niri)
Comment=Modular GTK4 + Wayland Desktop Suite on Niri
Exec=$SESSION_EXEC
Type=Application
DesktopNames=niri;sauce
EOF
  chmod 644 /usr/share/wayland-sessions/sauce-niri.desktop
fi

if command -v Hyprland >/dev/null 2>&1 || command -v hyprland >/dev/null 2>&1 || command -v start-hyprland >/dev/null 2>&1; then
  HYPR_EXEC="${SAUCE_SESSION_BIN:+$SAUCE_SESSION_BIN hyprland}"
  HYPR_EXEC="${HYPR_EXEC:-Hyprland}"
  cat > /usr/share/wayland-sessions/sauce-hyprland.desktop <<EOF
[Desktop Entry]
Name=Sauce (Hyprland)
Comment=Modular GTK4 + Wayland Desktop Suite on Hyprland
Exec=$HYPR_EXEC
Type=Application
DesktopNames=Hyprland;sauce
EOF
  chmod 644 /usr/share/wayland-sessions/sauce-hyprland.desktop
fi

if command -v strata >/dev/null 2>&1; then
  STRATA_EXEC="${SAUCE_SESSION_BIN:+$SAUCE_SESSION_BIN strata}"
  STRATA_EXEC="${STRATA_EXEC:-strata}"
  cat > /usr/share/wayland-sessions/sauce-strata.desktop <<EOF
[Desktop Entry]
Name=Sauce (Strata)
Comment=Modular GTK4 + Wayland Desktop Suite on Strata
Exec=$STRATA_EXEC
Type=Application
DesktopNames=strata;sauce
EOF
  chmod 644 /usr/share/wayland-sessions/sauce-strata.desktop
fi

# Choose greeter Wayland host: prefer lightweight single-app kiosk `cage` (zero WM dependency),
# falling back to `niri` when `cage` is not installed (or honor explicit SHELL_GREETER_COMPOSITOR=cage|niri).
GREETER_COMPOSITOR="${SHELL_GREETER_COMPOSITOR:-auto}"
if [[ "$GREETER_COMPOSITOR" == "auto" ]]; then
  if command -v cage >/dev/null 2>&1; then
    GREETER_COMPOSITOR="cage"
  elif command -v niri >/dev/null 2>&1; then
    GREETER_COMPOSITOR="niri"
  else
    echo "[greeter] Neither 'cage' nor 'niri' found in PATH. Install 'cage' (recommended) or 'niri'." >&2
    exit 1
  fi
fi

install -dm755 /etc/greetd
if [[ -f /etc/greetd/config.toml && ! -f /etc/greetd/config.toml.bak-shell ]]; then
  cp -p /etc/greetd/config.toml /etc/greetd/config.toml.bak-shell
  echo "[greeter] Backed up previous config to /etc/greetd/config.toml.bak-shell"
fi

case "$GREETER_COMPOSITOR" in
  cage)
    CAGE_BIN="$(command -v cage)"
    cat > /etc/greetd/config.toml <<EOF
[terminal]
vt = 1

[default_session]
command = "$CAGE_BIN -s -- /usr/local/lib/shell/bin/shell greeter"
user = "greeter"
EOF
    ;;
  niri)
    NIRI_BIN="$(command -v niri)"
    NIRI_CFG="$MODULE_DIR/niri.kdl"
    [[ -f "$NIRI_CFG" ]] || NIRI_CFG="$ROOT/dist/modules/greeter/niri.kdl"
    install -m644 "$NIRI_CFG" /etc/greetd/shell-niri.kdl
    "$NIRI_BIN" validate -c /etc/greetd/shell-niri.kdl
    cat > /etc/greetd/config.toml <<EOF
[terminal]
vt = 1

[default_session]
command = "$NIRI_BIN -c /etc/greetd/shell-niri.kdl -- /usr/local/lib/shell/bin/shell greeter"
user = "greeter"
EOF
    ;;
  *)
    echo "[greeter] Unsupported SHELL_GREETER_COMPOSITOR='$GREETER_COMPOSITOR' (use auto, cage, or niri)" >&2
    exit 1
    ;;
esac

chmod 644 /etc/greetd/config.toml
echo "[greeter] Installed cleanly (compositor: $GREETER_COMPOSITOR)! Next boot will launch isolated '/usr/local/lib/shell/bin/shell greeter'."
echo "          Rollback anytime: sauce module setup greeter uninstall"
