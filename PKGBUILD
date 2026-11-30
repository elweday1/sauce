# Maintainer: Nasser
pkgname=shell-git
pkgver=0.1.0
pkgrel=1
pkgdesc="Native GTK4 + Wayland desktop shell built on Svelte 5 and GJS"
arch=('x86_64' 'aarch64')
url="https://github.com/nasser/shell"
license=('MIT')
depends=(
  'gjs'
  'gtk4'
  'gtk4-layer-shell'
  'libadwaita'
  'libsoup3'
  'wayland'
  'pam'
  'libpulse'
  'upower'
  'networkmanager'
)
makedepends=(
  'nodejs'
  'npm'
  'gcc'
  'pkgconf'
  'wayland-protocols'
)
optdepends=(
  'niri: native Wayland compositor socket IPC (workspaces, outputs, DPMS)'
  'bluez: Bluetooth panel & device management'
  'brightnessctl: hardware backlight control fallback'
  'fprintd: fingerprint unlock on lockscreen'
  'matugen: Material You palette extraction from wallpaper'
  'z13ctl: ASUS ROG Flow Z13 telemetry, TDP & 80% battery charge cap'
)
source=()
sha256sums=()

build() {
  cd "$startdir"
  npm ci --no-audit --no-fund || npm install --no-audit --no-fund
  npm run build
}

package() {
  cd "$startdir"

  install -dm755 "$pkgdir/usr/lib/shell/dist/native"
  install -dm755 "$pkgdir/usr/lib/shell/assets"
  install -dm755 "$pkgdir/usr/bin"
  install -dm755 "$pkgdir/usr/lib/systemd/user"
  install -dm755 "$pkgdir/usr/share/shell/niri"

  install -m644 dist/shell.js "$pkgdir/usr/lib/shell/dist/shell.js"
  for helper in dist/native/shell-idle dist/native/shell-pam dist/native/shell-gamma; do
    if [[ -x "$helper" ]]; then
      install -m755 "$helper" "$pkgdir/usr/lib/shell/$helper"
    fi
  done

  if [[ -d assets ]]; then
    cp -a assets/. "$pkgdir/usr/lib/shell/assets/"
  fi

  install -dm755 "$pkgdir/usr/lib/shell/bin"
  install -m755 bin/shell "$pkgdir/usr/lib/shell/bin/shell"
  ln -sf /usr/lib/shell/bin/shell "$pkgdir/usr/bin/shell"
  install -m755 bin/shell-ipc "$pkgdir/usr/bin/shell-ipc"
  ln -sf /usr/bin/shell-ipc "$pkgdir/usr/lib/shell/bin/shell-ipc"

  sed 's|%h/.local/bin/shell|/usr/bin/shell|' systemd/shell.service \
    > "$pkgdir/usr/lib/systemd/user/shell.service"
  chmod 644 "$pkgdir/usr/lib/systemd/user/shell.service"

  install -m644 niri/shell.kdl "$pkgdir/usr/share/shell/niri/shell.kdl"
}
