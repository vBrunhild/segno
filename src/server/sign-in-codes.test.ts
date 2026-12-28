import { expect, test } from "bun:test";
import { Effect, Layer } from "effect";
import { TestClock } from "effect/testing";
import { SignInCodes } from "./sign-in-codes.ts";

const run = <A, E>(effect: Effect.Effect<A, E, SignInCodes>) =>
  Effect.runPromise(
    effect.pipe(
      Effect.provide(Layer.merge(SignInCodes.layer, TestClock.layer())),
    ),
  );

test("a code is valid once", () =>
  run(
    Effect.gen(function* () {
      const codes = yield* SignInCodes;
      const first = yield* codes.create;
      const second = yield* codes.create;
      expect(first).toMatch(/^[\w-]{43}$/);
      expect(second).not.toBe(first);

      const answers = yield* Effect.all([codes.use(first), codes.use(first)], {
        concurrency: "unbounded",
      });
      expect(answers).toEqual([true, false]);
      expect(yield* codes.use(second)).toBe(true);
      expect(yield* codes.use("unknown")).toBe(false);
    }),
  ));

test("a code is valid for one minute", () =>
  run(
    Effect.gen(function* () {
      const codes = yield* SignInCodes;
      const used = yield* codes.create;
      const old = yield* codes.create;

      yield* TestClock.adjust("59 seconds");
      expect(yield* codes.use(used)).toBe(true);

      yield* TestClock.adjust("1 second");
      expect(yield* codes.use(old)).toBe(false);
    }),
  ));
