import { Effect, Layer } from "effect";
import { CliError } from "effect/cli";
import { serverLayer } from "../server/server.ts";

const isPortInUse = (defect: unknown) =>
  defect instanceof Error && "code" in defect && defect.code === "EADDRINUSE";

export const serve = Layer.launch(serverLayer).pipe(
  // Effect reports a port in use as a defect.
  Effect.catchDefect((defect) =>
    isPortInUse(defect)
      ? Effect.fail(
          new CliError.UserError({
            cause: defect,
            userMessage:
              "The port is in use. Stop the other server or change SEGNO_PORT.",
          }),
        )
      : Effect.die(defect),
  ),
);
