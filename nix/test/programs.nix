# The programs of the test, each bundled into one file.
{
  lib,
  runCommand,
  stdenvNoCC,
  bun,
}: let
  fs = lib.fileset;

  dependencies = stdenvNoCC.mkDerivation {
    name = "segno-dependencies";
    src = fs.toSource {
      root = ../..;
      fileset = fs.unions [../../package.json ../../bun.lock];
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
    outputHash = "sha256-u2nT8CZrO3InR2eg7U1NYPeBPmiPsBZ9FJzQUal9Knw=";
  };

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
    bun build src/testing/real-vm/{server,worker,check-service}.ts --target bun --outdir $out
    bun build src/vm/guest-program.ts --target bun --outdir $out
  ''
