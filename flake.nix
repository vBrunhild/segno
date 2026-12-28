{
  description = "Segno";

  inputs = {
    nixpkgs.url = "github:NixOS/nixpkgs/nixpkgs-unstable";
    segno-vmd = {
      url = "git+file:///home/brunhild/repositories/segno-vmd?ref=HEAD";
      inputs.nixpkgs.follows = "nixpkgs";
    };
  };

  outputs = {
    self,
    nixpkgs,
    segno-vmd,
    ...
  }: let
    forAllSystems = nixpkgs.lib.genAttrs [
      "aarch64-linux"
      "x86_64-linux"
    ];
  in {
    devShells = forAllSystems (
      system: let
        pkgs = nixpkgs.legacyPackages.${system};
      in {
        default = pkgs.mkShell {
          buildInputs = [
            pkgs.bun
            pkgs.chromium
            pkgs.dbus
            pkgs.gnome-keyring
            pkgs.nodejs_24
            pkgs.postgresql
            pkgs.typescript-language-server
          ];

          # Bun loads libsecret for `Bun.secrets`, and libsecret needs glib.
          LD_LIBRARY_PATH = pkgs.lib.makeLibraryPath [
            pkgs.libsecret
            pkgs.glib
          ];
        };
      }
    );

    packages = forAllSystems (system: {
      default = nixpkgs.legacyPackages.${system}.callPackage ./nix/package.nix {};
    });

    checks.x86_64-linux.vm = import ./nix/test {
      inherit segno-vmd;
      segno = self.packages.x86_64-linux.default;
      pkgs = nixpkgs.legacyPackages.x86_64-linux;
    };
  };
}
