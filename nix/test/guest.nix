# A small image with the guest program. Everything except /data is in the initrd.
{
  pkgs,
  programs,
}: let
  inherit (pkgs) bash bun busybox socat;
  kernel = pkgs.linuxPackages.kernel;

  modules = pkgs.makeModulesClosure {
    kernel = kernel.modules;
    firmware = pkgs.runCommand "no-firmware" {} "mkdir -p $out/lib/firmware";
    rootModules = ["virtio_mmio" "virtio_blk" "vmw_vsock_virtio_transport" "ext4"];
  };

  init = pkgs.writeScript "init" ''
    #!${busybox}/bin/sh
    export PATH=${bash}/bin:${busybox}/bin
    mkdir -p /proc /sys /dev /data /run /tmp
    mount -t proc proc /proc
    mount -t sysfs sys /sys
    mount -t devtmpfs dev /dev
    for module in virtio_mmio virtio_blk vmw_vsock_virtio_transport ext4; do
      modprobe "$module"
    done
    # The driver can find the disk after modprobe returns.
    while [ ! -b /dev/vda ]; do sleep 0.1; done
    mount /dev/vda /data

    export HOME=/tmp SEGNO_GUEST_SOCKET=/run/guest.sock
    ${bun}/bin/bun --no-install ${programs}/guest-program.js &
    exec ${socat}/bin/socat VSOCK-LISTEN:1024,fork,reuseaddr UNIX-CONNECT:/run/guest.sock
  '';

  initrd = pkgs.makeInitrd {
    contents = [
      {
        object = init;
        symlink = "/init";
      }
      {
        object = "${modules}/lib/modules";
        symlink = "/lib/modules";
      }
    ];
  };

  spec = pkgs.writeText "image.json" (builtins.toJSON {
    version = 1;
    kernel = "vmlinux";
    initrd = "initrd";
    kernelArgs = "console=ttyS0 reboot=k panic=1";
    memoryMib = 1024;
    cpus = 1;
    readOnlyDisks = [];
    writeDisks = [
      {
        name = "data";
        file = "data.ext4";
      }
    ];
  });
in
  # Copies, because an import refuses links.
  pkgs.runCommand "segno-test-image" {nativeBuildInputs = [pkgs.e2fsprogs];} ''
    mkdir $out
    cp ${spec} $out/image.json
    cp ${kernel.dev}/vmlinux $out/vmlinux
    cp ${initrd}/initrd $out/initrd
    truncate -s 16M $out/data.ext4
    mkfs.ext4 -q $out/data.ext4
  ''
