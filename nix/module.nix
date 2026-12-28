# Segno, its database and the service for its VMs, for one user of a desktop.
{
  config,
  lib,
  pkgs,
  ...
}: let
  inherit (lib) mkDefault mkOption types;

  cfg = config.services.segno;

  podman = lib.getExe config.virtualisation.podman.package;

  container = "segno-postgres";

  # Only the user can open the runtime directory, so the address has no password.
  database = "postgres://segno@localhost/segno?host=$XDG_RUNTIME_DIR/segno/postgres";

  startPostgres = pkgs.writeShellScript "start-segno-postgres" ''
    exec ${podman} run ${lib.escapeShellArgs [
      "--detach"
      "--rm"
      "--replace"
      "--name=${container}"
      "--cgroups=split"
      "--sdnotify=conmon"
      "--log-driver=passthrough"
      "--network=none"
      "--cap-drop=all"
      "--security-opt=no-new-privileges"
      # The user of the image owns its files as the user of Segno.
      "--userns=keep-id:uid=999,gid=999"
      "--user=999:999"
      "--env=POSTGRES_USER=segno"
      "--env=POSTGRES_HOST_AUTH_METHOD=trust"
    ]} \
      --volume "$STATE_DIRECTORY:/var/lib/postgresql/data" \
      --volume "$RUNTIME_DIRECTORY:/var/run/postgresql" \
      ${lib.escapeShellArg cfg.postgresImage}
  '';

  waitForPostgres = pkgs.writeShellScript "wait-for-segno-postgres" ''
    set -o errexit

    # The first start also runs a temporary server, which has only a socket.
    until ${podman} exec ${container} pg_isready --quiet --host 127.0.0.1; do
      ${podman} container exists ${container}
      sleep 0.2
    done
  '';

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

    postgresImage = mkOption {
      type = types.str;
      default = "docker.io/paradedb/paradedb@sha256:eb163aa2c6e738f9b0b4a2f96dff2d21133bfe857684222bc4e54a3df7f05255";
      description = "The container image of the database. The default is ParadeDB 0.28.4 with Postgres 17.";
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

    virtualisation.podman.enable = true;

    systemd.user.services.segno-postgres = {
      description = "Database of Segno";
      unitConfig.ConditionUser = cfg.user;

      # Podman needs the setuid programs newuidmap and newgidmap.
      path = ["/run/wrappers"];

      startLimitIntervalSec = 0;
      serviceConfig = {
        Type = "notify";
        NotifyAccess = "all";
        # Podman splits the cgroup of the service. Without this, systemd cannot start ExecStartPost and ExecStop.
        Delegate = true;
        ExecStart = startPostgres;
        ExecStartPost = waitForPostgres;
        ExecStop = "${podman} stop --time 30 ${container}";
        Restart = "always";
        RestartSec = 10;

        # The first start downloads the image.
        TimeoutStartSec = "infinity";
        TimeoutStopSec = 60;

        StateDirectory = "segno/postgres";
        StateDirectoryMode = "0700";
        RuntimeDirectory = "segno/postgres";
        RuntimeDirectoryMode = "0700";
      };
    };

    # A service of the user, because the secrets are in the keyring of the desktop.
    systemd.user.services.segno = {
      description = "Segno";
      wantedBy = ["graphical-session.target"];
      wants = ["segno-postgres.service"];
      after = ["graphical-session.target" "segno-postgres.service"];
      unitConfig.ConditionUser = cfg.user;

      # Workflows use the programs of the user, such as git.
      enableDefaultPath = false;

      # The server also waits like this for "segno setup" and the keyring.
      startLimitIntervalSec = 0;
      serviceConfig = {
        ExecStart = "${program}/bin/segno serve";
        Restart = "always";
        RestartSec = 10;
      };
    };
  };
}