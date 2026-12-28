# The packages that Segno needs to run.
{
  lib,
  stdenvNoCC,
  bun,
}: let
  fs = lib.fileset;
in
  stdenvNoCC.mkDerivation {
    name = "segno-dependencies";
    src = fs.toSource {
      root = ./..;
      fileset = fs.unions [../package.json ../bun.lock];
    };
    nativeBuildInputs = [bun];
    buildPhase = ''
      export HOME=$TMPDIR
      bun install --production --frozen-lockfile --ignore-scripts --no-progress --backend=copyfile
    '';
    installPhase = ''
      mkdir $out
      mv node_modules $out/
    '';
    dontFixup = true;

    # Change it after each change of bun.lock.
    outputHashMode = "recursive";
    outputHash = "sha256-/Q9EK9+PwxKRvTxv2yhWG1PN6RnTj7tRy0bkLhrHc40=";
  }
