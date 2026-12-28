# The program `segno`. It runs from its source, because it builds workflows with this source.
{
  lib,
  callPackage,
  runCommand,
  writeShellApplication,
  bun,
  glib,
  libsecret,
  util-linux,
  xdg-utils,
}: let
  fs = lib.fileset;
  dependencies = callPackage ./dependencies.nix {};

  source = fs.toSource {
    root = ./..;
    fileset = fs.unions [../src ../package.json ../tsconfig.json];
  };

  program = runCommand "segno-program" {} ''
    cp -r ${source} $out
    chmod +w $out
    ln -s ${dependencies}/node_modules $out/node_modules
  '';
in
  writeShellApplication {
    name = "segno";
    runtimeInputs = [bun util-linux xdg-utils];
    text = ''
      # Bun loads libsecret for the keyring, and libsecret needs glib.
      export LD_LIBRARY_PATH="${lib.makeLibraryPath [libsecret glib]}''${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}"

      exec bun --no-install --no-env-file ${program}/src/cli/main.ts "$@"
    '';
  }
