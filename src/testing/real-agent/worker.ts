import { Effect, Schema } from "effect";
import { Activity } from "effect/workflow";
import { appendFileSync, readFileSync } from "node:fs";
import * as Agent from "../../agent/agent.ts";
import { runProcessWorker } from "../../process-worker.ts";
import { RunVms } from "../../vm/run-vms.ts";
import { implementWorkflow } from "../../workflow.ts";
import { RepairScript } from "./workflow.ts";

// It skips the last number if the file does not end with a line break.
const SCRIPT = `#!/usr/bin/env bash
total=0
while read -r number; do
  total=$((total + number))
done < "$1"
echo "$total"
`;

const PROOF = [
  "printf '10\\n-4\\n7' > /tmp/proof",
  "bash total.sh /tmp/proof",
  "bash total.sh --max /tmp/proof",
].join("; ");

const programmer = Agent.make("programmer", {
  instructions:
    "You repair and extend small bash scripts. Run a script to test it before you answer.",
  tools: [],
  output: Schema.Struct({ summary: Schema.String }),
  maxTurns: 12,
});

runProcessWorker([
  implementWorkflow(RepairScript, ({ log, model }) =>
    Effect.gen(function* () {
      appendFileSync(log, "worker\n");

      const vms = yield* RunVms;
      const vm = yield* vms
        .start({ name: "main", image: "test" })
        .pipe(Effect.orDie);
      const run = (command: string) =>
        vm.guest.runCommand({
          command,
          directory: "/data",
          timeoutSeconds: 20,
        });

      yield* Activity.make({
        name: "repair-script/prepare",
        execute: vm.guest
          .writeFile({
            path: "/data/total.sh",
            content: new TextEncoder().encode(SCRIPT),
          })
          .pipe(Effect.andThen(vm.guest.sync()), Effect.orDie),
      });

      const conversation = yield* programmer.start({
        model,
        checkout: { vm, directory: "/data" },
      });

      const repaired = yield* conversation.ask({
        name: "repair",
        prompt:
          "`bash total.sh <file>` prints the sum of the numbers in a file, one number on each line. It gives a wrong sum for some files. Find the cause and repair total.sh.",
      });

      yield* Activity.make({
        name: "repair-script/stop-vm",
        execute: Effect.gen(function* () {
          if (readFileSync(log, "utf8").includes("VM stopped")) return;

          appendFileSync(log, "VM stopped\n");
          // The answer never comes, because the VM stops first.
          yield* Effect.exit(run("reboot -f; sleep 10"));
          return yield* Effect.never;
        }),
      });

      const extended = yield* conversation.ask({
        name: "extend",
        prompt:
          "Now `bash total.sh --max <file>` must print the largest number of the file. The use without `--max` stays as it is.",
      });

      const proof = yield* Activity.make({
        name: "repair-script/proof",
        success: Schema.String,
        execute: run(PROOF).pipe(
          Effect.map(({ output }) => output),
          Effect.orDie,
        ),
      });

      return {
        repaired: repaired.summary,
        extended: extended.summary,
        proof,
      };
    }).pipe(Effect.scoped),
  ),
]);
