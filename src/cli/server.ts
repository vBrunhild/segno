import { Effect, Redacted } from "effect";
import { connect } from "../client.ts";
import { ClientSettings } from "./settings.ts";

export const connectToServer = Effect.gen(function* () {
  const { token, url } = yield* ClientSettings;

  return { client: yield* connect(Redacted.value(token), url.href), url };
});
