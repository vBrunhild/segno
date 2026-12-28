# The NixOS module of Segno: a server, its workers, the database and real VMs.
{
  pkgs,
  segno,
}: let
  programs = pkgs.callPackage ./programs.nix {};

  # The machine of the test has no internet.
  postgresImage = pkgs.dockerTools.pullImage {
    imageName = "docker.io/paradedb/paradedb";
    imageDigest = "sha256:eb163aa2c6e738f9b0b4a2f96dff2d21133bfe857684222bc4e54a3df7f05255";
    hash = "sha256-8qxxGRRPpka8x2f6tB67XIKcCgypCfQP/KhPcvSG15o=";
    finalImageTag = "test";
  };
in
  pkgs.testers.runNixOSTest {
    name = "segno";

    nodes.machine = {pkgs, ...}: {
      imports = [segno];

      virtualisation = {
        memorySize = 4096;
        cores = 2;
        diskSize = 12288;
      };

      users.users.ada = {
        isNormalUser = true;
        linger = true;
      };
      environment.systemPackages = [
        pkgs.bun
        pkgs.curl
        pkgs.dbus
        pkgs.gnome-keyring
        pkgs.jq
      ];
      environment.etc = {
        "vm-image".source = import ./guest.nix {inherit pkgs programs;};
        "segno".source = programs;
        "postgres-image".source = postgresImage;
        "dbus-session.conf".source = "${pkgs.dbus}/share/dbus-1/session.conf";
      };

      services.segno = {
        enable = true;
        user = "ada";
        postgresImage = "docker.io/paradedb/paradedb:test";
      };
      services.segno-vmd = {
        maxVms = 2;
        maxMemoryMib = 1024;
        maxCpus = 1;
      };

      # The test starts it after the import, because the settings need the image ID.
      systemd.user.services.segno = {
        environment.SEGNO_TOKEN = "a-token-for-the-tests";
        serviceConfig.EnvironmentFile = "/run/segno-images";
      };
    };

    testScript = builtins.readFile ./script.py;
  }
