Name:           sauce
Version:        0.2.0
Release:        1%{?dist}
Summary:        Minimal module-free Wayland shell host, Kit UI SDK, and sauce CLI
License:        MIT
URL:            https://github.com/elweday1/sauce
Source0:        %{name}-%{version}.tar.gz

BuildRequires:  gcc
BuildRequires:  make
BuildRequires:  nodejs
BuildRequires:  npm
BuildRequires:  pkgconfig
BuildRequires:  wayland-devel
BuildRequires:  wayland-protocols-devel

Requires:       gjs
Requires:       gtk4
Requires:       gtk4-layer-shell
Requires:       libsoup3
Requires:       libxkbcommon
Requires:       wayland
Requires:       gcc
Requires:       pkgconf-pkg-config
Requires:       wayland-protocols-devel

%description
Modular desktop suite for Wayland built on GTK 4, Svelte 5, GJS, and a native
C11 core. This base package provides only the module-free host runtime, Kit
widget SDK, Settings window, systemd user units, and sauce CLI.

%package modules
Summary:        Official drop-in module pack and compositor configs for Sauce
Requires:       %{name} = %{version}-%{release}
Requires:       NetworkManager
Requires:       pam
Requires:       pipewire
Requires:       polkit
Requires:       pulseaudio-libs
Requires:       udisks2
Requires:       upower
Requires:       wireplumber
Recommends:     bluez
Recommends:     fprintd
Recommends:     iio-sensor-proxy
Recommends:     grim
Recommends:     tesseract

%description modules
Official drop-in desktop modules (bar, dock, launcher, control-center, dash,
lock, greeter, notifications, wifi, bluetooth, audio, battery, displays, niri,
hyprland, strata, oobe, etc.) and compiled native helpers for Sauce.

%package desktop
Summary:        Complete Sauce Wayland desktop meta-package (host + official modules)
BuildArch:      noarch
Requires:       %{name} = %{version}-%{release}
Requires:       %{name}-modules = %{version}-%{release}

%description desktop
Meta-package installing both the Sauce host core and the official module pack
so fresh Wayland installs have working networking, bar, launcher, and OOBE out
of the box.

%prep
%autosetup -n %{name}-%{version}

%build
npm ci --no-audit --no-fund --prefer-offline || npm install --no-audit --no-fund
node tools/cli.mjs build

%install
make PREFIX=%{_prefix} DESTDIR=%{buildroot} install-core install-modules

%files
%license LICENSE THIRD_PARTY_LICENSES.md
%{_bindir}/sauce
%{_bindir}/sauce-session
%dir %{_libdir}/sauce
%{_libdir}/sauce/bin/
%{_libdir}/sauce/dist/*.js
%{_libdir}/sauce/dist/manifest.json
%{_libdir}/sauce/dist/chunks/
%{_libdir}/sauce/assets/
%{_userunitdir}/sauce.service
%{_userunitdir}/sauce-lock.service
%{_datadir}/sauce/presets/
%{_datadir}/wayland-sessions/sauce-niri.desktop
%{_datadir}/wayland-sessions/sauce-hyprland.desktop
%{_datadir}/wayland-sessions/sauce-strata.desktop

%files modules
%{_libdir}/sauce/dist/native/
%{_datadir}/sauce/modules/
%{_datadir}/sauce/compositors/

%files desktop

%changelog
* Mon Dec 14 2026 Sauce Maintainers <maintainers@sauce-desktop.local> - 0.2.0-1
- Split host core (sauce), official modules (sauce-modules), and meta-package (sauce-desktop)
- Add multi-compositor session launcher and drop-ins for Niri, Hyprland, and Strata
