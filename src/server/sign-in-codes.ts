/** Codes that open the board without showing the token to the owner. A restart of the server ends them. */
import { Clock, Context, Duration, Effect, Layer } from "effect";
import { createHash, randomBytes } from "node:crypto";

const LIFETIME = Duration.toMillis("1 minute");

const hashOf = (code: string) =>
  createHash("sha256").update(code).digest("base64url");

export class SignInCodes extends Context.Service<
  SignInCodes,
  {
    readonly create: Effect.Effect<string>;

    /** Returns whether the code was valid. A code is valid once, for one minute. */
    use(code: string): Effect.Effect<boolean>;
  }
>()("segno/server/SignInCodes") {
  static readonly layer = Layer.sync(SignInCodes, () => {
    const endTimes = new Map<string, number>();

    return {
      create: Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;
        for (const [hash, endTime] of endTimes)
          if (endTime <= now) endTimes.delete(hash);

        const code = randomBytes(32).toString("base64url");
        endTimes.set(hashOf(code), now + LIFETIME);

        return code;
      }),

      use: Effect.fn("SignInCodes.use")(function* (code) {
        const now = yield* Clock.currentTimeMillis;
        const hash = hashOf(code);
        const endTime = endTimes.get(hash);
        endTimes.delete(hash);

        return endTime !== undefined && now < endTime;
      }),
    };
  });
}
