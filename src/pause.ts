/** Lets a pause wait for the work that already started, and holds back new work. */
import { Context, Effect, Latch } from "effect";

/** Work inside of other work must not wait, because the pause waits for the outer work. */
const IsInWork = Context.Reference<boolean>("segno/IsInWork", {
  defaultValue: () => false,
});

export function makePauseGate() {
  const gate = Latch.makeUnsafe(true);
  let isPaused = false;
  let active = 0;

  const work = Effect.fnUntraced(function* <A, E, R>(
    effect: Effect.Effect<A, E, R>,
  ) {
    if (yield* IsInWork) return yield* effect;

    return yield* Effect.uninterruptibleMask(
      Effect.fnUntraced(function* (restore) {
        // A second pause can come before this fiber continues.
        while (isPaused) yield* restore(gate.await);
        active++;

        return yield* restore(effect).pipe(
          Effect.provideService(IsInWork, true),
          Effect.ensuring(
            Effect.sync(() => {
              active--;
            }),
          ),
        );
      }),
    );
  });

  const setPaused = (value: boolean) =>
    Effect.suspend(() => {
      isPaused = value;

      return value ? gate.close : gate.open;
    });

  /** Whether the run is paused and its work ended. */
  const isIdle = Effect.sync(() => isPaused && active === 0);

  return { work, setPaused, isIdle };
}
