/** What a worker can ask the program in its VM to do. */
import { Schema } from "effect";
import { Rpc, RpcGroup } from "effect/rpc";

/** The vsock port of the program in the VM. */
export const GUEST_PORT = 1024;

export const CommandResult = Schema.Struct({
  /** Null if the time limit stopped the command. */
  exitCode: Schema.NullOr(Schema.Int),

  /** The end of stdout and stderr together. */
  output: Schema.String,

  /** The number of bytes missing at the start of the output. */
  omittedBytes: Schema.Int,
});
export type CommandResult = typeof CommandResult.Type;

export class GuestFileError extends Schema.TaggedError<
  GuestFileError,
  { readonly brand: unique symbol }
>()("GuestFileError", { path: Schema.String, reason: Schema.String }) {}

export const Guest = RpcGroup.make(
  Rpc.make("runCommand", {
    payload: {
      command: Schema.String,
      directory: Schema.String,
      timeoutSeconds: Schema.Finite,
    },
    success: CommandResult,
  }),

  Rpc.make("readFile", {
    payload: { path: Schema.String },
    success: Schema.Uint8Array,
    error: GuestFileError,
  }),

  Rpc.make("writeFile", {
    payload: { path: Schema.String, content: Schema.Uint8Array },
    error: GuestFileError,
  }),

  /** Writes all changes to the disks, so that they survive a stop of the VM. */
  Rpc.make("sync"),
);
