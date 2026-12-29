import type { ModelProvider } from "../api.ts";

/** The server gives a worker only the keys of its run, one for each provider. */
export const KEY_SETTING = {
  radius: "SEGNO_RADIUS_API_KEY",
} as const satisfies Record<ModelProvider, string>;
