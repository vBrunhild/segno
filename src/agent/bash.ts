/** The tool that runs the commands of an agent in its VM. */
import { Context, Effect, Option, Schema } from "effect";
import { Tool, Toolkit } from "effect/ai";
import { ProcessWorker } from "../process-worker-service.ts";
import { CommandResult } from "../vm/guest.ts";
import type { Vm } from "../vm/vm.ts";

/** Where the commands of an agent run. Each agent can have its own. */
export class Checkout extends Context.Service<
  Checkout,
  {
    readonly vm: Vm;
    /** Each command starts here. */
    readonly directory: string;
  }
>()("segno/agent/Checkout") {}

const DEFAULT_SECONDS = 120;
const MAX_SECONDS = 1800;
/** After the time limit of the command, for its end and for `sync`. */
const EXTRA_SECONDS = 30;
const MAX_CHARACTERS = 30_000;

const RESTARTED =
  "The VM restarted. Programs that ran in the background are gone.";

export const Bash = Tool.make("bash", {
  description: [
    "Runs a command with bash in your VM.",
    "Each command starts in the directory of your checkout. A `cd` or a variable does not stay for the next command.",
    `The time limit is ${DEFAULT_SECONDS} seconds. Set \`timeoutSeconds\` for a longer command, at most ${MAX_SECONDS}. If \`exitCode\` is null, the time limit stopped the command.`,
    `You get only the last ${MAX_CHARACTERS} characters of the output. Write a long output to a file and search in it.`,
    "A program in the background ends with the VM.",
  ].join("\n"),
  parameters: Schema.Struct({
    command: Schema.String,
    timeoutSeconds: Schema.optionalKey(
      Schema.Finite.check(
        Schema.isBetween({ minimum: 1, maximum: MAX_SECONDS }),
      ),
    ),
  }),
  success: CommandResult,
  failure: Schema.String,
  dependencies: [Checkout],
});

const bashToolkit = Toolkit.make(Bash);

const shorten = ({
  exitCode,
  output,
  omittedBytes,
}: CommandResult): CommandResult => {
  // The cut can split a character of two code units.
  const end = output.slice(-MAX_CHARACTERS).replace(/^[\uDC00-\uDFFF]/, "");
  const cutBytes = Buffer.byteLength(output) - Buffer.byteLength(end);

  return { exitCode, output: end, omittedBytes: omittedBytes + cutBytes };
};

/** If the VM is lost, the worker stops, so that no result is saved. */
export const bashLayer = bashToolkit.toLayer(
  Effect.gen(function* () {
    const worker = yield* ProcessWorker;

    return bashToolkit.of({
      bash: ({ command, timeoutSeconds = DEFAULT_SECONDS }) => {
        const result = Effect.gen(function* () {
          const {
            vm: { guest },
            directory,
          } = yield* Checkout;
          const finished = yield* guest.runCommand({
            command,
            directory,
            timeoutSeconds,
          });
          yield* guest.sync();

          return shorten(finished);
        }).pipe(
          Effect.catchTags({
            GuestCommandError: ({ reason }) => Effect.fail(reason),
            RpcClientError: (error) =>
              Effect.logError("The connection to a VM broke", error).pipe(
                Effect.andThen(worker.stop),
              ),
          }),
        );

        // Stops the worker before it interrupts the command, because a VM that hangs cannot confirm that.
        const hang = Effect.sleep(
          `${timeoutSeconds + EXTRA_SECONDS} seconds`,
        ).pipe(
          Effect.andThen(Effect.logError("A VM does not answer")),
          Effect.andThen(worker.stop),
        );

        return Effect.raceFirst(result, hang);
      },
    });
  }),
);

/** For each result of `Bash`, also if the command did not run again after a restart. */
export const withRestartNote = Effect.fn("withRestartNote")(function* (
  result: Schema.Json,
): Effect.fn.Return<Schema.Json> {
  const checkout = yield* Effect.serviceOption(Checkout);
  if (Option.isNone(checkout)) return result;

  const isDue = yield* checkout.value.vm.takeRestartNotice;
  if (!isDue) return result;

  return typeof result === "string"
    ? `${result}\n\n${RESTARTED}`
    : { ...(result as Record<string, Schema.Json>), note: RESTARTED };
});
