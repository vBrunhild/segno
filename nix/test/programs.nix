# The programs of the test, each bundled into one file.
{
  lib,
  callPackage,
  runCommand,
  bun,
}: let
  fs = lib.fileset;

  dependencies = callPackage ../dependencies.nix {};

  source = fs.toSource {
    root = ../..;
    fileset = fs.unions [../../src ../../package.json ../../tsconfig.json];
  };
in
  runCommand "segno-test-programs" {nativeBuildInputs = [bun];} ''
    cp -r ${source} source
    chmod -R +w source
    cd source
    ln -s ${dependencies}/node_modules node_modules
    export HOME=$TMPDIR
    bun build src/testing/real-vm/{worker,check-service}.ts --target bun --outdir $out
    bun build src/vm/guest-program.ts --target bun --outdir $out
  ''
