#!/usr/bin/env bash
# Self-contained setup hook for `browser` (`sauce module setup browser [install|uninstall|status]`).
# Installs the Chromium-family extension, compiles/copies C11 Native Messaging relay, and writes host manifest.

set -euo pipefail

ACTION="${1:-install}"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
CFG_DIR="${XDG_CONFIG_HOME:-$HOME/.config}"
DATA_DIR="${XDG_DATA_HOME:-$HOME/.local/share}"
EXT_SRC="$SCRIPT_DIR/extension"
EXT_DST="${SAUCE_BROWSER_EXT_DIR:-$DATA_DIR/helium-notabs}"
BRIDGE_DST="$HOME/.local/bin/sauce-browser-bridge"
NM_HOST_DIR="${SAUCE_BROWSER_NM_DIR:-$CFG_DIR/net.imput.helium/NativeMessagingHosts}"
NM_HOST_JSON="$NM_HOST_DIR/com.sauce.browser_bridge.json"
LEGACY_NM_JSON="$NM_HOST_DIR/com.helium.notabs.json"
LEGACY_BRIDGE_BIN="$HOME/.local/bin/helium-favicon-bridge"
EXT_ID="hpgefifdiikpibnhmekfcpdgcpdcoffi"
SOCK_PATH="${XDG_RUNTIME_DIR:-/run/user/$(id -u)}/sauce-browser.sock"

EXT_FILES=(
  manifest.json
  service-worker.js
  background.js
  content-bridge.js
  page-hook.js
  pip.js
)

find_bridge_src() {
  local candidates=(
    "$SCRIPT_DIR/native/browser-bridge"
    "${SHELL_ROOT:-}/dist/native/browser-bridge"
    "$SCRIPT_DIR/../../../dist/native/browser-bridge"
  )
  for c in "${candidates[@]}"; do
    if [[ -n "$c" && -x "$c" ]]; then
      printf '%s\n' "$c"
      return 0
    fi
  done
  return 1
}

case "$ACTION" in
  status)
    echo "Extension dir : $EXT_DST ($( [[ -d "$EXT_DST" ]] && echo 'present' || echo 'missing' ))"
    echo "Bridge binary : $BRIDGE_DST ($( [[ -x "$BRIDGE_DST" ]] && echo 'present' || echo 'missing' ))"
    echo "NM host JSON  : $NM_HOST_JSON ($( [[ -f "$NM_HOST_JSON" ]] && echo 'present' || echo 'missing' ))"
    echo "Bridge socket : $SOCK_PATH ($( [[ -S "$SOCK_PATH" ]] && echo 'listening' || echo 'offline' ))"
    ;;

  uninstall)
    rm -f "$NM_HOST_JSON" "$LEGACY_NM_JSON" "$BRIDGE_DST" "$LEGACY_BRIDGE_BIN"
    rm -rf "$EXT_DST"
    echo "[browser] Uninstalled extension, native host binary, and NativeMessagingHost manifest."
    ;;

  install)
    if [[ ! -d "$EXT_SRC" ]]; then
      echo "[browser] Missing extension source directory: $EXT_SRC" >&2
      exit 1
    fi
    BRIDGE_SRC="$(find_bridge_src || true)"
    if [[ -z "$BRIDGE_SRC" ]]; then
      echo "[browser] Compiled browser-bridge binary not found. Run 'sauce build' first." >&2
      exit 1
    fi

    mkdir -p "$EXT_DST" "$(dirname "$BRIDGE_DST")" "$NM_HOST_DIR"

    for f in "${EXT_FILES[@]}"; do
      install -m 644 "$EXT_SRC/$f" "$EXT_DST/$f"
    done

    install -m 755 "$BRIDGE_SRC" "$BRIDGE_DST"

    TMP_NM="$(mktemp "$NM_HOST_DIR/.com.sauce.browser_bridge.XXXXXX.json")"
    cat > "$TMP_NM" <<EOF
{
  "name": "com.sauce.browser_bridge",
  "description": "Sauce Browser Bridge C11 Native Messaging relay",
  "path": "$BRIDGE_DST",
  "type": "stdio",
  "allowed_origins": [
    "chrome-extension://$EXT_ID/"
  ]
}
EOF
    chmod 644 "$TMP_NM"
    mv -f "$TMP_NM" "$NM_HOST_JSON"

    rm -f "$LEGACY_NM_JSON" "$LEGACY_BRIDGE_BIN"

    echo "[browser] Installed extension files to $EXT_DST"
    echo "[browser] Installed C11 native relay to $BRIDGE_DST"
    echo "[browser] Registered NativeMessagingHost at $NM_HOST_JSON"

    "$BRIDGE_DST" --reload || true
    ;;

  *)
    echo "Usage: $0 [install|uninstall|status]" >&2
    exit 2
    ;;
esac
