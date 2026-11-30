#!/usr/bin/env bash
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

echo "[shell-install] Building native shell bundle & C helpers..."
(cd "$ROOT" && npm run build)

mkdir -p \
  "$HOME/.local/bin" \
  "$HOME/.config/systemd/user" \
  "$HOME/.config/niri/shell" \
  "$HOME/.config/shell/themes"

ln -sf "$ROOT/bin/shell" "$HOME/.local/bin/shell"
ln -sf "$ROOT/bin/shell-ipc" "$HOME/.local/bin/shell-ipc"
chmod +x "$ROOT/bin/shell" "$ROOT/bin/shell-ipc"

cp -f "$ROOT/niri/shell.kdl" "$HOME/.config/niri/shell/shell.kdl"
cp -f "$ROOT/systemd/shell.service" "$HOME/.config/systemd/user/shell.service"

if command -v systemctl >/dev/null 2>&1; then
  systemctl --user daemon-reload
  systemctl --user enable shell.service
fi

echo "[shell-install] Installed binaries (~/.local/bin/shell, ~/.local/bin/shell-ipc),"
echo "                systemd unit (~/.config/systemd/user/shell.service),"
echo "                and Niri config (~/.config/niri/shell/shell.kdl)."
echo "                Drop custom CSS skins into ~/.config/shell/themes/*.css."
