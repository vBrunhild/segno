# Segno, its database and the service for its VMs, for one user of a desktop.
{
  config,
  lib,
  pkgs,
  ...
}: let
  inherit (lib) mkDefault mkOption types;

  cfg = config.services.segno;

  # Postgres knows the user from the socket, so the address has no password.
  database = "postgres://segno@localhost/segno?host=/run/postgresql";

  program = pkgs.writeShellScriptBin "segno" ''
    export SEGNO_DATABASE_URL="${"$"}{SEGNO_DATABASE_URL:-${database}}"
    exec ${cfg.package}/bin/segno "$@"
  '';
in {
  options.services.segno = {
    enable = lib.mkEnableOption "Segno";

    package = mkOption {
      type = types.package;
      description = "The Segno package. The module of the flake sets a default.";
    };

    user = mkOption {
      type = types.str;
      description = "The existing user who runs Segno. The module does not create it.";
    };
  };

  config = lib.mkIf cfg.enable {
    environment.systemPackages = [program];

    services.segno-vmd = {
      enable = true;
      user = cfg.user;
      maxVms = mkDefault 3;
      maxMemoryMib = mkDefault 2048;
      maxCpus = mkDefault 2;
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
      identMap = "segno ${cfg.user} segno";
      authentication = "local segno segno peer map=segno";

      # Without a port, because a database in a container often uses 5432.
      settings.listen_addresses = lib.mkOverride 90 "";
    };

    # A service of the user, because the secrets are in the keyring of the desktop.
    systemd.user.services.segno = {
      description = "Segno";
      wantedBy = ["graphical-session.target"];
      after = ["graphical-session.target"];
      unitConfig.ConditionUser = cfg.user;

      # Workflows use the programs of the user, such as git.
      enableDefaultPath = false;

      # The server also waits like this for "segno setup", the keyring and the database.
      startLimitIntervalSec = 0;
      serviceConfig = {
        ExecStart = "${program}/bin/segno serve";
        Restart = "always";
        RestartSec = 10;
      };
    };
  };
}
