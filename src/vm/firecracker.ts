/** Runs Firecracker micro VMs as child processes of the worker. */
import { BunHttpClient } from "@effect/platform-bun";
import { Effect, FileSystem, Path, Schedule, Schema, Stream } from "effect";
import { HttpClient, HttpClientRequest } from "effect/http";
import { ChildProcess } from "effect/process";
import { connectGuest } from "./guest-client.ts";
import { makeOutputTail } from "./output-tail.ts";

const START_TIME_LIMIT = "60 seconds";
const MAX_CONSOLE_BYTES = 8 * 1024;

/** Exists once the VM ran on its disks. The snapshot no longer matches them then. */
const STARTED_FILE = "started";
const SNAPSHOT_STATE = "vm.snap";
const SNAPSHOT_MEMORY = "vm.mem";

export interface VmPrograms {
  readonly bubblewrap: string;
  readonly firecracker: string;

  /** Firecracker and all libraries it needs. The jail contains only these. */
  readonly firecrackerFiles: ReadonlyArray<string>;
}

/** The guest sees the shared disks first and then the write disks, in this order. */
export interface VmImage {
  readonly kernel: string;
  readonly initrd: string;
  readonly bootArguments: string;
  readonly cpus: number;
  readonly memoryMib: number;
  readonly sharedDisks: ReadonlyArray<{
    readonly name: string;
    readonly path: string;
  }>;
  readonly writeDisks: ReadonlyArray<{
    readonly name: string;
    readonly sizeMib: number;
  }>;
}

export class VmStartFailed extends Schema.TaggedError<
  VmStartFailed,
  { readonly brand: unique symbol }
>()("VmStartFailed", { reason: Schema.String, console: Schema.String }) {}

// Paths in the jail. A snapshot contains them, so they are the same for each VM.
const sharedDiskPath = (name: string) => `/vm/shared/${name}`;
const writeDiskFile = (name: string) => `${name}.img`;

const machineConfig = (image: VmImage) => ({
  "boot-source": {
    kernel_image_path: "/vm/kernel",
    initrd_path: "/vm/initrd",
    boot_args: image.bootArguments,
  },
  drives: [
    ...image.sharedDisks.map(({ name }) => ({
      drive_id: name,
      path_on_host: sharedDiskPath(name),
      is_root_device: false,
      is_read_only: true,
    })),
    ...image.writeDisks.map(({ name }) => ({
      drive_id: name,
      path_on_host: writeDiskFile(name),
      is_root_device: false,
      is_read_only: false,
    })),
  ],
  "machine-config": { vcpu_count: image.cpus, mem_size_mib: image.memoryMib },
  vsock: { guest_cid: 3, uds_path: "vsock.sock" },
});

const readOnly = (source: string, target: string) => [
  "--ro-bind",
  source,
  target,
];

/** The jail has no network, no rights, and only the files of this VM. */
const jailArguments = (options: {
  readonly programs: VmPrograms;
  readonly image: VmImage;
  readonly directory: string;
  readonly snapshot: string | undefined;
}) => [
  "--unshare-all",
  "--unshare-user",
  "--disable-userns",
  "--die-with-parent",
  "--new-session",
  "--cap-drop",
  "ALL",
  "--clearenv",
  "--hostname",
  "vm",
  ...options.programs.firecrackerFiles.flatMap((path) => readOnly(path, path)),
  ...readOnly(options.image.kernel, "/vm/kernel"),
  ...readOnly(options.image.initrd, "/vm/initrd"),
  ...options.image.sharedDisks.flatMap(({ name, path }) =>
    readOnly(path, sharedDiskPath(name)),
  ),
  ...(options.snapshot === undefined
    ? []
    : [SNAPSHOT_STATE, SNAPSHOT_MEMORY].flatMap((file) =>
        readOnly(`${options.snapshot}/${file}`, `/vm/snapshot/${file}`),
      )),
  "--bind",
  options.directory,
  "/vm/disks",
  "--dev-bind",
  "/dev/kvm",
  "/dev/kvm",
  "--chdir",
  "/vm/disks",
];

/**
 * Starts a VM on the write disks in `directory` and stops it with the scope.
 * The first start creates the disks, from the snapshot if there is one.
 * Each later start boots from the disks.
 */
export const startVm = Effect.fn("startVm")(function* (options: {
  readonly programs: VmPrograms;
  readonly image: VmImage;

  /** Short, because the path of a Unix socket has at most 107 bytes. */
  readonly directory: string;

  /** A directory from `saveSnapshot`, made with the same image. */
  readonly snapshot?: string;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { directory, image, programs } = options;

  const startedFile = path.join(directory, STARTED_FILE);
  const apiSocket = path.join(directory, "api.sock");
  const vsock = path.join(directory, "vsock.sock");

  const console = makeOutputTail(MAX_CONSOLE_BYTES);
  const startFailed = (reason: string) =>
    new VmStartFailed({ reason, console: console.result().output });

  const markStarted = Effect.scoped(
    Effect.gen(function* () {
      const file = yield* fs.open(startedFile, { flag: "w" });
      yield* file.sync;
    }),
  );

  const createDisks = Effect.forEach(image.writeDisks, ({ name, sizeMib }) => {
    const file = writeDiskFile(name);
    const target = path.join(directory, file);

    // Both keep the disks sparse, so that they use only the space of their data.
    const command =
      options.snapshot === undefined
        ? ChildProcess.make("truncate", ["-s", `${sizeMib}M`, target])
        : ChildProcess.make("cp", [
            "--sparse=always",
            path.join(options.snapshot, file),
            target,
          ]);

    return Effect.scoped(
      Effect.gen(function* () {
        const process = yield* command;
        const code = Number(yield* process.exitCode);
        if (code !== 0)
          return yield* startFailed(`Cannot create the disk ${name}`);
      }),
    );
  });

  const restarted = yield* fs.exists(startedFile);
  const snapshot = restarted ? undefined : options.snapshot;

  yield* fs.makeDirectory(directory, { recursive: true });
  yield* fs.remove(apiSocket, { force: true });
  yield* fs.remove(vsock, { force: true });
  if (!restarted) yield* createDisks;

  if (snapshot === undefined) {
    yield* fs.writeFileString(
      path.join(directory, "vm.json"),
      JSON.stringify(machineConfig(image)),
    );
    yield* markStarted;
  }

  const process = yield* ChildProcess.make(
    programs.bubblewrap,
    [
      ...jailArguments({ programs, image, directory, snapshot }),
      programs.firecracker,
      "--api-sock",
      "api.sock",
      ...(snapshot === undefined ? ["--config-file", "vm.json"] : []),
    ],
    { stdin: "ignore", killSignal: "SIGKILL" },
  );
  yield* process.all.pipe(
    Stream.runForEach((chunk) => Effect.sync(() => console.add(chunk))),
    Effect.ignore,
    Effect.forkScoped,
  );

  /** Ends when the VM stops, for any reason. */
  const stopped = process.exitCode.pipe(Effect.ignore);

  const callApi = Effect.fn("Vm.callApi")(
    function* (method: "PUT" | "PATCH", resource: string, body: unknown) {
      const client = yield* HttpClient.HttpClient;
      const request = yield* HttpClientRequest.make(method)(
        `http://localhost/${resource}`,
      ).pipe(HttpClientRequest.bodyJson(body));

      const response = yield* client.execute(request);
      if (response.status >= 300)
        return yield* startFailed(
          `Firecracker refused ${resource}: ${yield* response.text}`,
        );
    },
    Effect.provide(BunHttpClient.layerOptions({ unix: apiSocket })),
  );

  const restore = Effect.gen(function* () {
    yield* fs.exists(apiSocket).pipe(
      Effect.repeat({
        until: (exists) => exists,
        schedule: Schedule.spaced("5 millis"),
      }),
    );
    yield* callApi("PUT", "snapshot/load", {
      snapshot_path: `/vm/snapshot/${SNAPSHOT_STATE}`,
      mem_backend: {
        backend_type: "File",
        backend_path: `/vm/snapshot/${SNAPSHOT_MEMORY}`,
      },
      resume_vm: false,
    });

    // Before the VM runs, so that old memory never meets changed disks.
    yield* markStarted;
    yield* callApi("PATCH", "vm", { state: "Resumed" });
  });

  const start = Effect.gen(function* () {
    if (snapshot !== undefined) yield* restore;
    return yield* connectGuest(vsock);
  });

  const guest = yield* start.pipe(
    Effect.raceFirst(
      stopped.pipe(
        Effect.andThen(() => Effect.fail(startFailed("The VM stopped"))),
      ),
    ),
    Effect.timeoutOrElse({
      duration: START_TIME_LIMIT,
      orElse: () =>
        Effect.fail(startFailed(`No answer after ${START_TIME_LIMIT}`)),
    }),
  );

  return { guest, restarted, stopped, callApi, directory };
});

export type Vm = Effect.Success<ReturnType<typeof startVm>>;

/** Turns the directory of the VM into a snapshot. The VM stays paused, so close its scope. */
export const saveSnapshot = Effect.fn("saveSnapshot")(function* (vm: Vm) {
  yield* vm.guest.sync();
  yield* vm.callApi("PATCH", "vm", { state: "Paused" });
  yield* vm.callApi("PUT", "snapshot/create", {
    snapshot_type: "Full",
    snapshot_path: SNAPSHOT_STATE,
    mem_file_path: SNAPSHOT_MEMORY,
  });
});
