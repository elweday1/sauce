# Maintainer: elweday1 <41899209+elweday1@users.noreply.github.com>
pkgbase=sauce
pkgname=('sauce' 'sauce-modules' 'sauce-desktop')
pkgver=0.3.0
pkgrel=1
pkgdesc="Modular desktop suite for Wayland built with GTK 4, Svelte 5, GJS, and a native C11 core"
arch=('x86_64' 'aarch64')
url="https://github.com/elweday1/sauce"
license=('MIT')
makedepends=(
  'git'
  'nodejs'
  'npm'
  'gcc'
  'make'
  'pkgconf'
  'wayland-protocols'
  'gjs'
  'gtk4'
  'gtk4-layer-shell'
  'libsoup3'
  'wayland'
  'libxkbcommon'
)
source=("${pkgbase}::git+${url}.git")
sha256sums=('SKIP')

pkgver() {
  local src_root="${srcdir}/${pkgbase}"
  [[ -d "$src_root" ]] || src_root="${startdir}"
  cd "$src_root"
  if git describe --long --tags --abbrev=7 >/dev/null 2>&1; then
    git describe --long --tags --abbrev=7 | sed 's/^v//;s/\([^-]*-g\)/r\1/;s/-/./g'
  else
    printf "0.3.0.r%s.%s" "$(git rev-list --count HEAD)" "$(git rev-parse --short=7 HEAD)"
  fi
}

prepare() {
  local src_root="${srcdir}/${pkgbase}"
  [[ -d "$src_root" ]] || src_root="${srcdir}"
  [[ -f "${src_root}/package.json" ]] || src_root="${startdir}"
  cd "$src_root"
  npm ci --no-audit --no-fund --prefer-offline || npm install --no-audit --no-fund
}

build() {
  local src_root="${srcdir}/${pkgbase}"
  [[ -d "$src_root" ]] || src_root="${srcdir}"
  [[ -f "${src_root}/package.json" ]] || src_root="${startdir}"
  cd "$src_root"
  node tools/cli.mjs build
}

package_sauce() {
  pkgdesc="Minimal module-free Wayland shell host, #sys/#ui/#kit platform SDK, Settings, and sauce CLI"
  depends=(
    'gjs'
    'gtk4'
    'gtk4-layer-shell'
    'libsoup3'
    'wayland'
    'libxkbcommon'
    'gcc'
    'pkgconf'
    'wayland-protocols'
  )
  optdepends=(
    'sauce-modules: official module pack (bar, dock, launcher, lock, wifi, audio, niri, etc.)'
    'niri: scrolling-tiling Wayland compositor support'
    'hyprland: dynamic tiling Wayland compositor support'
    'strata: Strata Wayland compositor support'
    'greetd: standalone display manager integration'
    'cage: lightweight Wayland kiosk compositor for greetd'
  )
  local src_root="${srcdir}/${pkgbase}"
  [[ -d "$src_root" ]] || src_root="${srcdir}"
  [[ -f "${src_root}/package.json" ]] || src_root="${startdir}"
  cd "$src_root"
  make PREFIX=/usr DESTDIR="$pkgdir" install-core
}

package_sauce-modules() {
  pkgdesc="Official drop-in module pack and compositor configs for Sauce"
  depends=(
    'sauce'
    'pam'
    'libpulse'
    'pipewire'
    'wireplumber'
    'upower'
    'networkmanager'
    'polkit'
    'udisks2'
  )
  optdepends=(
    'libadwaita: optional Adwaita dialog & gesture enhancements'
    'adwaita-fonts: default Adwaita Sans and Adwaita Mono UI typography'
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
    'geoclue: system geolocation'
    'z13ctl: ASUS ROG Flow Z13 telemetry, TDP & 80% battery charge cap'
  )
  local src_root="${srcdir}/${pkgbase}"
  [[ -d "$src_root" ]] || src_root="${srcdir}"
  [[ -f "${src_root}/package.json" ]] || src_root="${startdir}"
  cd "$src_root"
  make PREFIX=/usr DESTDIR="$pkgdir" install-modules
}

package_sauce-desktop() {
  pkgdesc="Complete Sauce Wayland desktop meta-package (host core + official modules)"
  depends=('sauce' 'sauce-modules')
}
