{
  description = "Sauce — Modular Desktop Suite for Wayland (split host + official module pack)";

  inputs = {
    nixpkgs.url = "github:NixOS/nixpkgs/nixos-unstable";
  };

  outputs = { self, nixpkgs }:
    let
      systems = [ "x86_64-linux" "aarch64-linux" ];
      forAllSystems = f: nixpkgs.lib.genAttrs systems (system: f nixpkgs.legacyPackages.${system});
    in {
      packages = forAllSystems (pkgs:
        let
          version = "0.2.0";
          nativeBuildInputs = with pkgs; [
            gcc
            gnumake
            nodejs_22
            pkg-config
            wayland-protocols
            wrapGAppsHook4
          ];
          buildInputs = with pkgs; [
            gjs
            gtk4
            gtk4-layer-shell
            libsoup_3
            wayland
            libxkbcommon
          ];
          mkSaucePkg = { pname, target, extraPath ? [] }:
            pkgs.stdenv.mkDerivation {
              inherit pname version nativeBuildInputs buildInputs;
              src = self;
              dontWrapGApps = true;
              buildPhase = ''
                runHook preBuild
                export HOME="$TMPDIR/home"
                mkdir -p "$HOME"
                node tools/cli.mjs build
                runHook postBuild
              '';
              installPhase = ''
                runHook preInstall
                make PREFIX="$out" DESTDIR="" ${target}
                runHook postInstall
              '';
              meta = with pkgs.lib; {
                description = "Modular Wayland desktop built on GTK 4, Svelte 5, and GJS";
                homepage = "https://github.com/elweday1/sauce";
                license = licenses.mit;
                platforms = systems;
              };
            };
          sauceCore = mkSaucePkg { pname = "sauce"; target = "install-core"; };
          sauceModules = mkSaucePkg { pname = "sauce-modules"; target = "install-modules"; };
          sauceDesktop = pkgs.symlinkJoin {
            name = "sauce-desktop-${version}";
            paths = [ sauceCore sauceModules ];
          };
        in {
          sauce = sauceCore;
          sauce-modules = sauceModules;
          sauce-desktop = sauceDesktop;
          default = sauceDesktop;
        });

      devShells = forAllSystems (pkgs: {
        default = pkgs.mkShell {
          packages = with pkgs; [
            gcc
            gnumake
            nodejs_22
            pkg-config
            gjs
            gtk4
            gtk4-layer-shell
            libsoup_3
            wayland
            wayland-protocols
            libxkbcommon
          ];
        };
      });
    };
}
