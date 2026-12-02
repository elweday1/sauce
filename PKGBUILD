# Maintainer: Nasser
pkgname=shell-git
pkgver=0.2.0
pkgrel=1
pkgdesc="Modular native GTK4 + Wayland desktop suite built on Svelte 5, GJS, and native C core"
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
  'libxkbcommon'
  'pam'
  'libpulse'
  'pipewire'
  'wireplumber'
  'upower'
  'networkmanager'
  'polkit'
  'udisks2'
)
makedepends=(
  'nodejs'
  'npm'
  'gcc'
  'pkgconf'
  'wayland-protocols'
)
optdepends=(
  'niri: scrolling-tiling Wayland compositor IPC, overview, dynamic cast & keybinds'
  'bluez: Bluetooth management & Agent1 pairing'
  'fprintd: native D-Bus fingerprint unlock'
  'iio-sensor-proxy: 0 Hz event-driven auto-rotate & ambient light auto-brightness'
  'ddcutil: external monitor DDC/CI brightness control'
  'grim: region/window/screen screenshot capture'
  'satty: screenshot annotation & redaction editor'
  'tesseract: offline OCR'
  'zbar: QR code decoding'
  'gpu-screen-recorder: hardware-accelerated screen recording'
  'phosh-osk-stevia: Wayland on-screen keyboard for 2-in-1 tablets'
  'wvkbd: lightweight Wayland on-screen keyboard fallback'
  'greetd: standalone login session integration'
  'cage: lightweight Wayland kiosk compositor for greetd login greeter'
  'geoclue: system geolocation'
  'z13ctl: ASUS ROG Flow Z13 telemetry, TDP & 80% battery charge cap'
)
source=()
sha256sums=()

prepare() {
  local src_root="${srcdir}/${pkgname}"
  [[ -d "$src_root" ]] || src_root="${srcdir}"
  [[ -f "${src_root}/package.json" ]] || src_root="${startdir}"
  cd "$src_root"
  npm ci --no-audit --no-fund --prefer-offline || npm install --no-audit --no-fund
}

build() {
  local src_root="${srcdir}/${pkgname}"
  [[ -d "$src_root" ]] || src_root="${srcdir}"
  [[ -f "${src_root}/package.json" ]] || src_root="${startdir}"
  cd "$src_root"
  node tools/cli.mjs build
}

package() {
  local src_root="${srcdir}/${pkgname}"
  [[ -d "$src_root" ]] || src_root="${srcdir}"
  [[ -f "${src_root}/package.json" ]] || src_root="${startdir}"
  cd "$src_root"

  install -dm755 \
    "$pkgdir/usr/lib/shell/bin" \
    "$pkgdir/usr/lib/shell/dist/native" \
    "$pkgdir/usr/lib/shell/dist/chunks" \
    "$pkgdir/usr/lib/shell/assets" \
    "$pkgdir/usr/bin" \
    "$pkgdir/usr/lib/systemd/user" \
    "$pkgdir/usr/share/shell/compositors" \
    "$pkgdir/usr/share/shell/presets"

  # Single compiled native C entrypoint / IPC / launcher / setup binary (zero Node at runtime!)
  install -m755 dist/shell "$pkgdir/usr/lib/shell/bin/shell"
  ln -sf "/usr/lib/shell/bin/shell" "$pkgdir/usr/bin/shell"

  # Compiled JS bundles & runtime manifest (100% generic — zero hardcoded module names!)
  for js in dist/*.js; do
    [[ -f "$js" ]] && install -m644 "$js" "$pkgdir/usr/lib/shell/$js"
  done
  [[ -f dist/manifest.json ]] && install -m644 dist/manifest.json "$pkgdir/usr/lib/shell/dist/manifest.json"
  if [[ -d dist/chunks ]]; then
    cp -rL --no-preserve=ownership,mode dist/chunks/. "$pkgdir/usr/lib/shell/dist/chunks/"
  fi

  # All compiled native binaries & shared libs (excluding build-time gen/ intermediates)
  for bin in dist/native/*; do
    [[ -f "$bin" ]] && install -m755 "$bin" "$pkgdir/usr/lib/shell/$bin"
  done

  # Staged module setup hooks & assets discovered from manifests
  if [[ -d dist/modules ]]; then
    install -dm755 "$pkgdir/usr/lib/shell/dist/modules"
    cp -rL --no-preserve=ownership,mode dist/modules/. "$pkgdir/usr/lib/shell/dist/modules/"
  fi

  if [[ -d assets ]]; then
    cp -rL --no-preserve=ownership,mode assets/. "$pkgdir/usr/lib/shell/assets/"
  fi

  sed 's|%h/.local/bin/shell|/usr/bin/shell|' systemd/shell.service \
    > "$pkgdir/usr/lib/systemd/user/shell.service"
  chmod 644 "$pkgdir/usr/lib/systemd/user/shell.service"
  if [[ -f systemd/shell-lock.service ]]; then
    sed 's|%h/.local/bin/shell|/usr/bin/shell|' systemd/shell-lock.service \
      > "$pkgdir/usr/lib/systemd/user/shell-lock.service"
    chmod 644 "$pkgdir/usr/lib/systemd/user/shell-lock.service"
  fi

  if [[ -d compositors ]]; then
    cp -rL --no-preserve=ownership,mode compositors/. "$pkgdir/usr/share/shell/compositors/"
  fi
  cp -rL --no-preserve=ownership,mode presets/*.json "$pkgdir/usr/share/shell/presets/"
}
