# The NixOS module of Segno: a server, its workers, the database and real VMs.
{
  pkgs,
  segno,
}: let
  programs = pkgs.callPackage ./programs.nix {};
in
  pkgs.testers.runNixOSTest {
    name = "segno";

    nodes.machine = {pkgs, ...}: {
      imports = [segno];

      virtualisation = {
        memorySize = 4096;
        cores = 2;
        diskSize = 6144;
      };

      # The name is not "segno", because the role of the database has that name.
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
        "dbus-session.conf".source = "${pkgs.dbus}/share/dbus-1/session.conf";
      };

      services.segno = {
        enable = true;
        user = "ada";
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
