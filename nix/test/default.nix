# Segno with the real segno-vmd: a server, its workers and their VMs.
{
  pkgs,
  segno-vmd,
  segno,
}: let
  programs = pkgs.callPackage ./programs.nix {};
in
  pkgs.testers.runNixOSTest {
    name = "segno";

    nodes.machine = {
      lib,
      pkgs,
      ...
    }: {
      imports = [segno-vmd.nixosModules.default];

      virtualisation = {
        memorySize = 4096;
        cores = 2;
        diskSize = 6144;
      };

      users.users.segno.isNormalUser = true;
      environment.systemPackages = [
        segno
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

      services.segno-vmd = {
        enable = true;
        user = "segno";
        maxVms = 2;
        maxMemoryMib = 1024;
        maxCpus = 1;
      };

      services.postgresql = {
        enable = true;
        ensureDatabases = ["segno"];
        ensureUsers = [
          {
            name = "segno";
            ensureDBOwnership = true;
          }
        ];
        authentication = lib.mkForce ''
          local all all trust
          host all all 127.0.0.1/32 trust
        '';
      };

      # The test starts it after the import, because the settings need the image ID.
      systemd.services.segno = {
        environment = {
          SEGNO_TOKEN = "a-token-for-the-tests";
          SEGNO_DATABASE_URL = "postgres://segno@127.0.0.1/segno";
        };
        serviceConfig = {
          User = "segno";
          EnvironmentFile = "/run/segno-images";
          ExecStart = "${segno}/bin/segno serve";
        };
      };
    };

    testScript = builtins.readFile ./script.py;
  }
